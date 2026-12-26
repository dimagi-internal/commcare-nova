// A Project move can stage bytes in the private bucket, but only its final
// reauthorized transaction may give anyone a Library row that names them.
// Hold the sorted content locks through that commit: another upload or the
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
	getStoredObjectSize,
} from "@/lib/storage/media";
import { withMediaObjectKeyLocks } from "@/lib/storage/mediaObjectKeyLock";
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
	lockedDb?: Kysely<AppDatabase>,
): Promise<MediaAssetRecord[]> {
	const rows = await loadAssetsByIds(ids, projectId, lockedDb);
	const byId = new Map(rows.map((row) => [row.id, row]));
	return ids.map((id) => {
		const source = byId.get(id);
		if (source?.status !== "ready" || !isMediaKind(source.kind)) {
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
	for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt++) {
		try {
			if (existing) {
				const size = await getStoredObjectSize(destinationKey);
				if (size !== null) {
					if (size !== source.sizeBytes || size !== existing.sizeBytes) {
						throw new Error("The destination file has an unexpected size.");
					}
					return;
				}
			}
			const stored = await getStoredObjectMetadata(source.gcsObjectKey);
			if (!stored || stored.size !== source.sizeBytes) {
				throw new Error("The source file is missing or incomplete.");
			}
			// The write may have landed even if storage loses the response.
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
 * The checked-out session owns both sides of every distinct content identity
 * in global order. Reuse it for all SQL through commit, even when multiple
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
	const initial = await loadSources(ids, args.fromProjectId);
	const keys = initial.flatMap((row) => [
		row.gcsObjectKey,
		gcsObjectKeyFor(args.toProjectId, row.contentHash, row.extension),
	]);
	const attempted = new Set<string>();
	try {
		const committed = await withMediaObjectKeyLocks(keys, async (lockedDb) => {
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
			for (const [index, source] of sources.entries()) {
				const { contentHash } = source;
				if (
					initial[index].contentHash !== contentHash ||
					initial[index].gcsObjectKey !== source.gcsObjectKey
				) {
					throw new MediaCopyFailedError(source.id, {
						cause: new Error(
							"The source file changed while it was being moved.",
						),
					});
				}
				// Multiple historical source ids can name the same content.
				// Copy once and use the same destination id on every carrier.
				let target = targets.get(contentHash);
				if (!target) {
					const winner = existing.get(contentHash);
					const destinationKey =
						winner?.gcsObjectKey ??
						gcsObjectKeyFor(args.toProjectId, contentHash, source.extension);
					const destinationId = winner?.id ?? asMediaAssetId(randomUUID());
					target = { source, destinationKey, destinationId, existing: winner };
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
		});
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
