// A Project move can stage bytes in the private bucket, but only its final
// reauthorized transaction may give anyone a Library row that names them.
// Hold both Projects' media gates through that commit: another upload or the
// last-reference cleanup must not replace or remove a staged object between
// verification and publication. No app, membership or asset row lock spans GCS.

import "server-only";

import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import type { CommitMoveResult, ProjectMoveMedia } from "@/lib/db/apps";
import {
	findReadyAssetsForMove,
	loadAssetsByIds,
	type MediaAssetRecord,
} from "@/lib/db/mediaAssets";
import type { AppDatabase } from "@/lib/db/pg";
import {
	asMediaAssetId,
	gcsObjectKeyFor,
	isMediaKind,
	type MediaAssetId,
} from "@/lib/domain/multimedia";
import { log } from "@/lib/logger";
import {
	copyAssetObjectIfAbsent,
	getStoredObjectMetadata,
} from "@/lib/storage/media";
import { mediaObjectProjectId } from "@/lib/storage/mediaObjectIdentity";
import { withProjectMediaMoveLocks } from "@/lib/storage/mediaObjectKeyLock";
import { mapWithConcurrency } from "@/lib/utils/concurrency";
import { cleanupUnpublishedAssetObject } from "./assetDeletion";

const MEDIA_COPY_CONCURRENCY = 6;
const MAX_COPY_ATTEMPTS = 3;
const COPY_RETRY_DELAY_MS = 250;

export class MediaCopyFailedError extends Error {
	readonly name = "MediaCopyFailedError";
	constructor(
		readonly assetId: string,
		options?: { cause?: unknown },
	) {
		super(`Failed to copy media asset ${assetId} to the destination Project.`, {
			cause: options?.cause,
		});
	}
}

/** Only authored Blueprint media moves. A conversation retains its own
 * evidence, including its document extracts, independently of Library rows. */
async function loadSources(
	ids: readonly MediaAssetId[],
	projectId: string,
	lockedDb: Kysely<AppDatabase>,
): Promise<MediaAssetRecord[]> {
	const rows = await loadAssetsByIds(ids, projectId, lockedDb);
	const byId = new Map(rows.map((row) => [row.id, row]));
	return ids.map((id) => {
		const source = byId.get(id);
		if (
			source?.status !== "ready" ||
			!isMediaKind(source.kind) ||
			mediaObjectProjectId(source.gcsObjectKey) !== projectId
		) {
			throw new MediaCopyFailedError(id, {
				cause: new Error("The referenced source file is unavailable."),
			});
		}
		return source;
	});
}

interface CopyTarget {
	readonly source: MediaAssetRecord;
	readonly destinationKey: string;
	readonly destinationId: MediaAssetId;
	readonly existing: MediaAssetRecord | undefined;
}

/**
 * A missing object for an already-held hash can be repaired from the locked
 * source. Never overwrite an existing generation or change its metadata.
 * Pin the source generation on copy and verify the resulting length, checksum
 * and type, including after a storage response was lost.
 */
async function stageCopy(
	{ source, destinationKey, existing }: CopyTarget,
	attempted: Set<string>,
): Promise<void> {
	let lastError: unknown;
	let stored: Awaited<ReturnType<typeof getStoredObjectMetadata>> = null;
	for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt++) {
		try {
			// A retry can only adopt the original validated generation's bytes.
			stored ??= await getStoredObjectMetadata(source.gcsObjectKey);
			if (
				!stored?.generation ||
				!stored.checksum ||
				stored.size !== source.sizeBytes ||
				stored.contentType !== source.mimeType
			) {
				stored = null;
				throw new Error("The source file is missing or incomplete.");
			}
			if (existing) {
				if (
					existing.sizeBytes !== stored.size ||
					existing.mimeType !== stored.contentType
				) {
					throw new Error("The destination file metadata does not match.");
				}
				// A previous move may have failed verification after creating
				// the repair object. A ready row alone cannot vouch for it.
				if (!attempted.has(destinationKey)) {
					const destination = await getStoredObjectMetadata(destinationKey);
					if (destination) {
						if (
							!destination.generation ||
							destination.size !== stored.size ||
							destination.checksum !== stored.checksum ||
							destination.contentType !== stored.contentType
						) {
							throw new Error(
								"The destination file does not match the source.",
							);
						}
						return;
					}
				}
			}
			// The write may have landed even if storage loses the response.
			// Once attempted, always replay via verified create-only copy.
			attempted.add(destinationKey);
			await copyAssetObjectIfAbsent({
				sourceGcsObjectKey: source.gcsObjectKey,
				sourceGeneration: stored.generation,
				destinationGcsObjectKey: destinationKey,
				expectedSize: stored.size,
				expectedChecksum: stored.checksum,
				expectedContentType: stored.contentType,
			});
			return;
		} catch (error) {
			lastError = error;
			if (attempt < MAX_COPY_ATTEMPTS) {
				await new Promise((resolve) =>
					setTimeout(resolve, COPY_RETRY_DELAY_MS * attempt),
				);
			}
		}
	}
	throw new MediaCopyFailedError(source.id, { cause: lastError });
}

/**
 * The checked-out session owns the two Project media gates in global order.
 * Reuse it for all SQL through commit, even when multiple
 * moves or uploads contend for the same small connection pool.
 */
export async function withStagedProjectMedia(
	args: {
		readonly assetIds: readonly MediaAssetId[];
		readonly fromProjectId: string;
		readonly toProjectId: string;
	},
	commit: (media: ProjectMoveMedia) => Promise<CommitMoveResult>,
): Promise<CommitMoveResult> {
	const ids = [...new Set(args.assetIds)].sort();
	if (ids.length === 0) return commit({ assetIdMap: new Map() });
	const attempted = new Set<string>();
	try {
		const committed = await withProjectMediaMoveLocks(
			args.fromProjectId,
			args.toProjectId,
			async (lockedDb) => {
				const sources = await loadSources(ids, args.fromProjectId, lockedDb);
				const existing = await findReadyAssetsForMove(
					lockedDb,
					args.toProjectId,
					[...new Set(sources.map((row) => row.contentHash))],
				);
				const targets = new Map<string, CopyTarget>();
				const assetIdMap = new Map<MediaAssetId, MediaAssetId>();
				const newCopies = new Map<
					MediaAssetId,
					{ contentHash: string; gcsObjectKey: string }
				>();
				for (const source of sources) {
					const { contentHash } = source;
					// Multiple historical source ids can name the same content.
					// Copy once and use the same destination id on every carrier.
					let target = targets.get(contentHash);
					if (!target) {
						const winner = existing.get(contentHash);
						const destinationKey =
							winner?.gcsObjectKey ??
							gcsObjectKeyFor(args.toProjectId, contentHash, source.extension);
						if (mediaObjectProjectId(destinationKey) !== args.toProjectId) {
							throw new MediaCopyFailedError(source.id, {
								cause: new Error(
									"The destination file is outside the Project.",
								),
							});
						}
						const destinationId = winner?.id ?? asMediaAssetId(randomUUID());
						target = {
							source,
							destinationKey,
							destinationId,
							existing: winner,
						};
						targets.set(contentHash, target);
						if (!winner)
							newCopies.set(destinationId, {
								contentHash,
								gcsObjectKey: destinationKey,
							});
					}
					assetIdMap.set(source.id, target.destinationId);
				}

				// The generic mapper rejects at the first error. Capture it here so
				// every started write finishes before unlock and cleanup.
				let failure: unknown;
				await mapWithConcurrency(
					[...targets.values()],
					MEDIA_COPY_CONCURRENCY,
					async (target) => {
						if (failure) return;
						try {
							await stageCopy(target, attempted);
						} catch (error) {
							failure ??= error;
						}
					},
				);
				if (failure) throw failure;
				return commit({ assetIdMap, stagedMedia: { lockedDb, newCopies } });
			},
		);
		if (committed.kind === "moved") attempted.clear();
		return committed;
	} finally {
		// Reacquire each key only after releasing the full lock set. This
		// check retains every committed winner, including an ambiguous COMMIT
		// and a competing upload that published while cleanup waited.
		await mapWithConcurrency(
			[...attempted],
			MEDIA_COPY_CONCURRENCY,
			async (key) => {
				try {
					await cleanupUnpublishedAssetObject(key);
				} catch (error) {
					log.error("[move-app] unpublished media cleanup failed", error, {
						gcsObjectKey: key,
					});
				}
			},
		);
	}
}
