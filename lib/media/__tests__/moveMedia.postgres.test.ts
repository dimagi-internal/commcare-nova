// Real Project membership, app moves, media publication, Project gates and
// destination read routes. The synthetic viewer and storage are controlled.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { sql } from "kysely";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { whileBlocked } from "@/__tests__/helpers/postgresBarrier";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { GET as getMedia } from "@/app/api/media/[assetId]/route";
import { GET as getLibrary } from "@/app/api/media/library/route";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	commitAppProjectMove,
	commitGuardedBatch,
	loadApp,
	prepareAppProjectMove,
	replaceExactMediaReferencesForApp,
} from "@/lib/db/apps";
import { ProjectMoveDeniedError } from "@/lib/db/commitGuard";
import {
	insertReadyAsset,
	insertReadyAssetsInTransaction,
	loadAssetById,
	type ReadyAssetInsert,
	type WireMediaAsset,
} from "@/lib/db/mediaAssets";
import { deleteMediaAssetForActor } from "@/lib/db/mediaDeletion";
import { moveAppToProject } from "@/lib/db/moveAppToProject";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { gcsObjectKeyFor, type MediaAssetId } from "@/lib/domain/multimedia";
import { MediaCopyFailedError, withStagedProjectMedia } from "../moveMedia";

const { objects, contentTypes, copy } = vi.hoisted(() => ({
	objects: new Map<string, Buffer>(),
	contentTypes: new Map<string, string>(),
	copy: vi.fn<typeof import("@/lib/storage/media").copyAssetObjectIfAbsent>(),
}));

vi.mock("@/lib/auth-utils", () => ({
	requireSession: async () => ({ user: { id: "destination-viewer" } }),
}));
vi.mock("@/lib/storage/media", () => ({
	copyAssetObjectIfAbsent: copy,
	getStoredObjectMetadata: async (key: string) => metadata(key),
	getStoredObjectSize: async (key: string) => objects.get(key)?.length ?? null,
	streamAsset: (key: string) => Readable.from([objects.get(key)]),
	deleteAsset: async (key: string) => {
		objects.delete(key);
	},
}));

const h = setupAppStateTestDb("move_media_", {
	authSchema: "migrated",
	poolMax: 3,
});
const ACTOR = "move-owner";
const SOURCE = "source";
const DESTINATION = "destination";
const APP = "moving-app";
const args = {
	appId: APP,
	actorUserId: ACTOR,
	fromProjectId: SOURCE,
	toProjectId: DESTINATION,
};
const commitArgs = {
	actorUserId: ACTOR,
	expectedFromProjectId: SOURCE,
	toProjectId: DESTINATION,
};
const PNG = readFileSync(join(import.meta.dirname, "fixtures", "pattern.png"));
const JPEG = readFileSync(join(import.meta.dirname, "fixtures", "pattern.jpg"));

function metadata(key: string) {
	const bytes = objects.get(key);
	return bytes
		? {
				size: bytes.length,
				generation: "1",
				checksum: createHash("sha256").update(bytes).digest("hex"),
				contentType:
					contentTypes.get(key) ??
					(key.endsWith(".png") ? "image/png" : "image/jpeg"),
			}
		: null;
}

function storeCopy(input: Parameters<typeof copy>[0]) {
	const source = objects.get(input.sourceGcsObjectKey);
	if (!source) throw new Error("Missing source object");
	const replay = objects.has(input.destinationGcsObjectKey);
	if (!replay) objects.set(input.destinationGcsObjectKey, source);
	const actual = metadata(input.destinationGcsObjectKey);
	if (
		actual?.size !== input.expectedSize ||
		actual.checksum !== input.expectedChecksum ||
		actual.contentType !== input.expectedContentType
	) {
		throw new Error("Storage verification failed");
	}
	return { destinationGeneration: "2", replay };
}

beforeEach(async () => {
	objects.clear();
	contentTypes.clear();
	copy.mockReset().mockImplementation(async (input) => storeCopy(input));
	await h.seedProjectMember(ACTOR, SOURCE, "owner");
	await h.seedApp({
		owner: ACTOR,
		id: "destination-app",
		project_id: DESTINATION,
	});
	await h.seedProjectMember("destination-viewer", DESTINATION, "viewer");
});

async function image(name: string, bytes: Buffer, project = SOURCE) {
	const contentHash = createHash("sha256").update(bytes).digest("hex");
	const extension = bytes === PNG ? ".png" : ".jpg";
	const key = gcsObjectKeyFor(project, contentHash, extension);
	objects.set(key, bytes);
	return insertReadyAsset({
		assetId: testMediaAssetId(name),
		owner: ACTOR,
		project_id: project,
		kind: "image",
		contentHash,
		gcsObjectKey: key,
		originalFilename: name + extension,
		extension,
		mimeType: bytes === PNG ? "image/png" : "image/jpeg",
		mediaFormat: bytes === PNG ? "png" : "jpeg",
		sizeBytes: bytes.length,
	});
}

async function appWithFiles(logo: MediaAssetId, icon?: MediaAssetId, id = APP) {
	const doc = buildDoc(
		{
			appName: "Visit",
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Record visit",
							type: "survey",
							fields: [{ kind: "text", id: "note" }],
						},
					],
				},
			],
		},
		(draft) => {
			draft.logo = logo;
			if (icon) draft.modules[draft.moduleOrder[0]].icon = icon;
		},
	);
	await h.seedAppWithBlueprint(doc, { id, owner: ACTOR, projectId: SOURCE });
	await h.withTransaction((tx) =>
		replaceExactMediaReferencesForApp(tx, { appId: id, projectId: SOURCE }),
	);
	return doc.moduleOrder[0];
}

async function library(): Promise<WireMediaAsset[]> {
	const response = await getLibrary(
		new NextRequest("http://localhost/api/media/library?appId=destination-app"),
	);
	expect(response.status).toBe(200);
	return (await response.json()).assets;
}

async function read(id: MediaAssetId) {
	const response = await getMedia(
		new NextRequest(`http://localhost/api/media/${id}`),
		{ params: Promise.resolve({ assetId: id }) },
	);
	return {
		status: response.status,
		bytes: Buffer.from(await response.arrayBuffer()),
	};
}

function destinationKeys() {
	return [...objects.keys()].filter((key) =>
		key.startsWith(`projects/${DESTINATION}/`),
	);
}

it("publishes only with the app, keeps a ready winner and leaves the source sibling intact", async () => {
	const logo = await image("logo", PNG);
	const icon = await image("icon", JPEG);
	const winner = await image("kept", JPEG, DESTINATION);
	const moduleId = await appWithFiles(logo.id, icon.id);
	await appWithFiles(logo.id, undefined, "sibling");
	const preparation = await prepareAppProjectMove({
		...commitArgs,
		appId: APP,
	});
	if (preparation.kind !== "ready") throw new Error("App is unavailable");
	let pendingId: MediaAssetId | undefined;
	const result = await whileBlocked(
		h,
		(pg) => pg.query("LOCK TABLE app_changes IN SHARE MODE"),
		() =>
			withStagedProjectMedia(
				{ ...args, assetIds: preparation.assetIds },
				async (media) => {
					if (!media.stagedMedia) throw new Error("Missing locked session");
					const locks = await sql<{ mode: string }>`
						SELECT mode FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'
					`.execute(media.stagedMedia.lockedDb);
					expect(locks.rows).toEqual([
						{ mode: "ExclusiveLock" },
						{ mode: "ExclusiveLock" },
					]);
					pendingId = media.assetIdMap.get(logo.id);
					return commitAppProjectMove(APP, { ...commitArgs, ...media });
				},
			),
		async () => {
			if (!pendingId) throw new Error("No staged file");
			expect(destinationKeys()).toHaveLength(2);
			expect((await library()).map((row) => row.id)).toEqual([winner.id]);
			expect(await read(winner.id)).toEqual({ status: 200, bytes: JPEG });
			expect((await read(pendingId)).status).toBe(404);
			expect((await read(logo.id)).status).toBe(404);
			expect((await h.readAppRow(APP))?.project_id).toBe(SOURCE);
		},
	);
	expect(result.kind).toBe("moved");
	if (!pendingId) throw new Error("No committed file");
	expect(await read(pendingId)).toEqual({ status: 200, bytes: PNG });
	expect(await read(winner.id)).toEqual({ status: 200, bytes: JPEG });
	expect((await library()).map((row) => row.id).sort()).toEqual(
		[pendingId, winner.id].sort(),
	);
	expect(await loadAssetById(pendingId)).toMatchObject({
		project_id: DESTINATION,
		mediaFormat: "png",
		originalFilename: "logo.png",
	});
	expect((await loadApp(APP))?.blueprint).toMatchObject({
		logo: pendingId,
		modules: { [moduleId]: { icon: winner.id } },
	});
	expect(await loadAssetById(winner.id)).toEqual(winner);
	expect((await loadApp("sibling"))?.blueprint.logo).toBe(logo.id);
	expect(objects.get(logo.gcsObjectKey)).toEqual(PNG);
	expect(copy).toHaveBeenCalledTimes(1);
});

it("discards private copies after a destination role change during storage", async () => {
	const logo = await image("logo", PNG);
	await appWithFiles(logo.id);
	copy.mockImplementationOnce(async (input) => {
		const written = storeCopy(input);
		await h.seedProjectMember(ACTOR, DESTINATION, "viewer");
		return written;
	});
	await expect(moveAppToProject(args)).rejects.toBeInstanceOf(
		ProjectMoveDeniedError,
	);
	expect(copy).toHaveBeenCalledTimes(1);
	expect(await library()).toEqual([]);
	expect(destinationKeys()).toEqual([]);
	expect((await h.readAppRow(APP))?.project_id).toBe(SOURCE);
	expect(objects.get(logo.gcsObjectKey)).toEqual(PNG);
});

it("rolls back every ready row if writing the Project change fails after publication", async () => {
	const logo = await image("logo", PNG);
	const icon = await image("icon", JPEG);
	await appWithFiles(logo.id, icon.id);
	await h.pool().query(`
		CREATE FUNCTION fail_change() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF (SELECT count(*) FROM media_assets WHERE project_id = 'destination') = 2 THEN
				RAISE EXCEPTION 'late move failure';
			END IF;
			RETURN NEW;
		END $$;
		CREATE TRIGGER fail_change BEFORE INSERT ON app_changes
		FOR EACH ROW EXECUTE FUNCTION fail_change();
	`);
	await expect(moveAppToProject(args)).rejects.toThrow("late move failure");
	expect(await library()).toEqual([]);
	expect(destinationKeys()).toEqual([]);
	expect((await h.readAppRow(APP))?.project_id).toBe(SOURCE);
});

it("retries a failed byte copy and reclaims all attempted keys, even after a lost storage reply", async () => {
	const logo = await image("logo", PNG);
	const icon = await image("icon", JPEG);
	await appWithFiles(logo.id, icon.id);
	const failure = new Error("storage response lost");
	copy.mockImplementation(async (input) => {
		const written = storeCopy(input);
		if (input.sourceGcsObjectKey === icon.gcsObjectKey) throw failure;
		return written;
	});
	await expect(moveAppToProject(args)).rejects.toMatchObject({
		name: "MediaCopyFailedError",
		assetId: icon.id,
		cause: failure,
	});
	expect(
		copy.mock.calls.filter(
			([input]) => input.sourceGcsObjectKey === icon.gcsObjectKey,
		),
	).toHaveLength(3);
	expect(await library()).toEqual([]);
	expect(destinationKeys()).toEqual([]);
	expect(objects.get(logo.gcsObjectKey)).toEqual(PNG);
	expect(objects.get(icon.gcsObjectKey)).toEqual(JPEG);
});

it("drops a file removed during staging and publishes only the fresh set", async () => {
	const logo = await image("logo", PNG);
	const icon = await image("icon", JPEG);
	await appWithFiles(logo.id, icon.id);
	copy.mockImplementationOnce(async (input) => {
		const written = storeCopy(input);
		await commitGuardedBatch({
			appId: APP,
			expectedProjectId: SOURCE,
			batchId: crypto.randomUUID(),
			mutations: admitMutationBatch([{ kind: "setAppLogo", logo: null }]),
			actorUserId: ACTOR,
			kind: "autosave",
		});
		return written;
	});
	await expect(moveAppToProject(args)).resolves.toMatchObject({
		kind: "moved",
	});
	expect((await library()).map((row) => row.contentHash)).toEqual([
		icon.contentHash,
	]);
	expect(destinationKeys()).toEqual([
		gcsObjectKeyFor(DESTINATION, icon.contentHash, icon.extension),
	]);
	expect((await loadApp(APP))?.blueprint.logo).toBeUndefined();
});

it("rolls back new files when a deduplication winner disappears and retries with a new copy", async () => {
	const logo = await image("logo", PNG);
	const icon = await image("icon", JPEG);
	const winner = await image("winner", JPEG, DESTINATION);
	const moduleId = await appWithFiles(logo.id, icon.id);
	copy.mockImplementationOnce(async (input) => {
		const written = storeCopy(input);
		await deleteMediaAssetForActor({ assetId: winner.id, actorUserId: ACTOR });
		return written;
	});
	await expect(moveAppToProject(args)).resolves.toMatchObject({
		kind: "moved",
	});
	expect(
		copy.mock.calls.filter(
			([input]) => input.sourceGcsObjectKey === logo.gcsObjectKey,
		),
	).toHaveLength(2);
	expect(await loadAssetById(winner.id)).toBeNull();
	const moved = await loadApp(APP);
	const newIcon = moved?.blueprint.modules[moduleId].icon;
	expect(newIcon).toBeDefined();
	expect(newIcon).not.toBe(winner.id);
	expect((await library()).map((row) => row.id).sort()).toEqual(
		[moved?.blueprint.logo, newIcon].sort(),
	);
});

it("retains a committed duplicate-source copy even when the move reply is lost", async () => {
	const logo = await image("logo", PNG);
	const duplicate = await image("duplicate", PNG);
	const moduleId = await appWithFiles(logo.id, duplicate.id);
	const lost = new Error("lost commit reply");
	await expect(
		withStagedProjectMedia(
			{ ...args, assetIds: [logo.id, duplicate.id] },
			async (media) => {
				const result = await commitAppProjectMove(APP, {
					...commitArgs,
					...media,
				});
				if (result.kind !== "moved")
					throw new Error("Expected successful move");
				throw lost;
			},
		),
	).rejects.toBe(lost);
	const rows = await library();
	expect(rows).toHaveLength(1);
	expect(await read(rows[0].id)).toEqual({ status: 200, bytes: PNG });
	expect((await loadApp(APP))?.blueprint).toMatchObject({
		logo: rows[0].id,
		modules: { [moduleId]: { icon: rows[0].id } },
	});
	expect(copy).toHaveBeenCalledTimes(1);
});

it("replays a verified repair after a lost storage response without duplicating a ready row", async () => {
	const logo = await image("logo", PNG);
	const winner = await image("winner", PNG, DESTINATION);
	objects.delete(winner.gcsObjectKey);
	await appWithFiles(logo.id);
	copy.mockImplementationOnce(async (input) => {
		storeCopy(input);
		throw new Error("Lost repair response");
	});
	await expect(moveAppToProject(args)).resolves.toMatchObject({
		kind: "moved",
	});
	expect((await loadApp(APP))?.blueprint.logo).toBe(winner.id);
	expect(await read(winner.id)).toEqual({ status: 200, bytes: PNG });
	expect(copy).toHaveBeenCalledTimes(2);
});

it.each(["checksum", "content type"])(
	"rejects a same-size repair with the wrong %s on retry and on a fresh move",
	async (mismatch) => {
		const logo = await image("logo", PNG);
		const winner = await image("winner", PNG, DESTINATION);
		objects.delete(winner.gcsObjectKey);
		await appWithFiles(logo.id);
		copy.mockImplementationOnce(async (input) => {
			if (mismatch === "checksum") {
				objects.set(input.destinationGcsObjectKey, Buffer.alloc(PNG.length));
			} else {
				contentTypes.set(input.destinationGcsObjectKey, "image/jpeg");
			}
			return storeCopy(input);
		});
		await expect(moveAppToProject(args)).rejects.toMatchObject({
			name: "MediaCopyFailedError",
			cause: { message: "Storage verification failed" },
		});
		expect(copy).toHaveBeenCalledTimes(3);
		expect(objects.get(winner.gcsObjectKey)?.length).toBe(PNG.length);
		copy.mockClear();
		await expect(moveAppToProject(args)).rejects.toBeInstanceOf(
			MediaCopyFailedError,
		);
		expect(copy).not.toHaveBeenCalled();
		expect((await h.readAppRow(APP))?.project_id).toBe(SOURCE);
		expect(await loadAssetById(winner.id)).toEqual(winner);
		expect(objects.get(logo.gcsObjectKey)).toEqual(PNG);
	},
);

it("publishes many ready rows in bounded statements and preserves per-file optional metadata", async () => {
	await h.pool().query(`
		CREATE TABLE batch_sizes (n int);
		CREATE FUNCTION record_batch() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			INSERT INTO batch_sizes SELECT count(*) FROM inserted;
			RETURN NULL;
		END $$;
		CREATE TRIGGER record_batch AFTER INSERT ON media_assets
		REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION record_batch();
	`);
	const rows = Array.from({ length: 1001 }, (_, index): ReadyAssetInsert => {
		const contentHash = index.toString(16).padStart(64, "0");
		return {
			assetId: testMediaAssetId(`file-${index}`),
			owner: ACTOR,
			project_id: DESTINATION,
			kind: "image",
			contentHash,
			gcsObjectKey: gcsObjectKeyFor(DESTINATION, contentHash, ".png"),
			originalFilename: `file-${index}.png`,
			extension: ".png",
			mimeType: "image/png",
			mediaFormat: "png",
			sizeBytes: PNG.length,
			...(index === 1 && { dimensions: { width: 32, height: 24 } }),
		};
	});
	await h.withTransaction((tx) => insertReadyAssetsInTransaction(tx, rows));
	expect(
		(await h.pool().query("SELECT n FROM batch_sizes ORDER BY n")).rows,
	).toEqual([{ n: 1 }, { n: 1000 }]);
	expect((await loadAssetById(rows[0].assetId))?.dimensions).toBeUndefined();
	expect((await loadAssetById(rows[1].assetId))?.dimensions).toEqual({
		width: 32,
		height: 24,
	});
	expect(await loadAssetById(rows[1000].assetId)).toMatchObject({
		status: "ready",
		displayName: "file-1000.png",
	});
});

it("refuses unavailable or library-only source ids before any storage write", async () => {
	const foreign = await image("foreign", PNG, DESTINATION);
	const document = await insertReadyAsset({
		assetId: testMediaAssetId("document"),
		project_id: SOURCE,
		owner: ACTOR,
		contentHash: "a".repeat(64),
		mimeType: "application/pdf",
		kind: "pdf",
		extension: ".pdf",
		gcsObjectKey: "projects/source/document.pdf",
		originalFilename: "requirements.pdf",
		sizeBytes: 20,
	});
	for (const id of [foreign.id, document.id, testMediaAssetId("missing")]) {
		await expect(
			withStagedProjectMedia({ ...args, assetIds: [id] }, async () => {
				throw new Error("Unexpected commit");
			}),
		).rejects.toBeInstanceOf(MediaCopyFailedError);
	}
	expect(copy).not.toHaveBeenCalled();
});
