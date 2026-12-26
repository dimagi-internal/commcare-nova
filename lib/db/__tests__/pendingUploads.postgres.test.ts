import { sql } from "kysely";
import { expect, it } from "vitest";
import {
	confirmAssetReady,
	createPendingAsset,
	loadAssetById,
	publishPendingAssetForActor,
} from "../mediaAssets";
import { setupAppStateTestDb } from "./appStateTestDb";

const h = setupAppStateTestDb("pending_uploads_", { poolMax: 3 });
const upload = {
	project_id: "project-one",
	owner: "uploader",
	contentHash: "a".repeat(64),
	extension: ".txt",
	kind: "text",
	mimeType: "text/plain",
	sizeBytes: 12,
	originalFilename: "notes.txt",
} as const;

it("reaps the oldest pending attempts in this Project only, with a bounded batch and a confirmation grace period", async () => {
	const other = await createPendingAsset({
		...upload,
		project_id: "project-two",
	});
	const custom = await createPendingAsset({
		...upload,
		gcsObjectKey: "projects/project-one/custom.txt",
	});
	const ready = await createPendingAsset(upload);
	await confirmAssetReady({
		assetId: ready.assetId,
		gcsObjectKey: "projects/project-one/ready.txt",
	});
	const grace = await createPendingAsset(upload);
	const old = [];
	for (let i = 0; i < 34; i++)
		old.push((await createPendingAsset(upload)).assetId);
	await sql`UPDATE media_assets SET created_at = now() - interval '4 days'`.execute(
		h.db(),
	);
	await sql`UPDATE media_assets SET created_at = now() - interval '30 hours' WHERE id=${grace.assetId}`.execute(
		h.db(),
	);
	await sql`UPDATE media_assets SET created_at = now() - interval '3 days' WHERE id IN (${old[32]},${old[33]})`.execute(
		h.db(),
	);
	const current = await createPendingAsset(upload);
	const ids = async () =>
		(await h.db().selectFrom("media_assets").select("id").execute())
			.map((row) => row.id)
			.sort();
	const retained = [
		other.assetId,
		custom.assetId,
		ready.assetId,
		grace.assetId,
		current.assetId,
	];
	expect(await ids()).toEqual([...retained, ...old.slice(32)].sort());
	const next = await createPendingAsset(upload);
	expect(await ids()).toEqual([...retained, next.assetId].sort());
});

it("skips a confirming attempt and never restores metadata when expiration wins first", async () => {
	await h.seedProjectMember(upload.owner, upload.project_id, "editor");
	const confirmed = await createPendingAsset(upload);
	const expired = await createPendingAsset(upload);
	await sql`UPDATE media_assets SET created_at = now() - interval '4 days'`.execute(
		h.db(),
	);
	const finalKey = "projects/project-one/notes.txt";
	await h
		.db()
		.transaction()
		.execute(async (tx) => {
			await confirmAssetReady(
				{ assetId: confirmed.assetId, gcsObjectKey: finalKey },
				tx,
			);
			await createPendingAsset(upload);
			expect(await loadAssetById(expired.assetId)).toBeNull();
		});
	expect(await loadAssetById(confirmed.assetId)).toMatchObject({
		status: "ready",
		gcsObjectKey: finalKey,
	});
	expect(
		await publishPendingAssetForActor(
			{
				assetId: expired.assetId,
				actorUserId: upload.owner,
				expectedProjectId: upload.project_id,
				gcsObjectKey: finalKey,
				mimeType: upload.mimeType,
				extension: upload.extension,
			},
			h.db(),
		),
	).toEqual({ kind: "not_found" });
	expect(await loadAssetById(expired.assetId)).toBeNull();
});
