import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { whileBlocked } from "@/__tests__/helpers/postgresBarrier";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { readToolConversionImpact } from "@/lib/agent/conversionImpact";
import {
	buildCaseTypeMap,
	withProjectContext,
	withSchemaContext,
} from "@/lib/case-store";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	commitAppProjectMoveInTransaction,
	softDeleteApp,
} from "@/lib/db/apps";
import { CommitReauthError } from "@/lib/db/commitGuard";
import { proseText } from "@/lib/domain/prose";
import { conversionImpactAction } from "../caseDataBinding";
import { preflightCasePropertyRenamesAction } from "../casePropertyRenamePreflight";

const OWNER = "owner";
const VIEWER = "viewer";
const SOURCE = "source";
const DESTINATION = "destination";
vi.mock("@/lib/auth-utils", () => ({
	getSession: async () => ({
		user: { id: VIEWER, name: "Nia", email: "nia@fixtures.invalid" },
	}),
}));

const h = setupAppStateTestDb("case_review_", {
	authSchema: "migrated",
	poolMax: 3,
});
const conversion = {
	caseType: "patient",
	property: "old_name",
	toType: "int",
} as const;
const unavailable = { kind: "error", message: "App not found." };

async function seedReview() {
	const doc = buildDoc({
		appName: "Records",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "old_name", label: proseText("Old"), data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Record",
						type: "survey",
						fields: [f({ kind: "text", id: "answer" })],
					},
				],
			},
		],
	});
	const appId = await h.seedAppWithBlueprint(doc, {
		owner: OWNER,
		projectId: SOURCE,
	});
	await h.seedProjectMember(VIEWER, SOURCE, "viewer");
	const schema = await withSchemaContext();
	await schema.applySchemaChange({
		appId,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	for (const worker of ["Nia", "Ava"]) {
		const store = await withProjectContext(SOURCE, OWNER, worker);
		await store.insert({
			appId,
			row: {
				case_type: "patient",
				case_name: worker,
				status: "open",
				properties: { old_name: worker },
			},
		});
	}
	return appId;
}

it("keeps the viewer's access locked through the data read and refuses a concurrent revocation that wins", async () => {
	const appId = await seedReview();
	const preview = () => conversionImpactAction({ appId, ...conversion });
	const impact = await whileBlocked(
		h,
		(pg) => pg.query("LOCK TABLE parked_case_values IN ACCESS EXCLUSIVE MODE"),
		preview,
		async (settled, pg) => {
			expect(settled).toBe(false);
			await expect(
				pg.query("SELECT id FROM apps WHERE id = $1 FOR UPDATE NOWAIT", [
					appId,
				]),
			).rejects.toMatchObject({ code: "55P03" });
		},
	);
	expect(impact).toEqual({
		kind: "impact",
		totalWithValue: 2,
		uncastable: 2,
		alreadyHeld: 0,
		samples: expect.arrayContaining(["Ava", "Nia"]),
	});
	await expect(
		readToolConversionImpact(
			{ appId, projectId: SOURCE, actorUserId: VIEWER },
			conversion,
		),
	).rejects.toBeInstanceOf(CommitReauthError);

	const denied = await whileBlocked(
		h,
		(pg) =>
			pg.query(
				'DELETE FROM auth_member WHERE "userId" = $1 AND "organizationId" = $2',
				[VIEWER, SOURCE],
			),
		preview,
		async (settled) => {
			expect(settled).toBe(false);
		},
		undefined,
		"COMMIT",
	);
	expect(denied).toEqual(unavailable);
});

it("refuses a conversion already opened on the source Project when a move wins, even for an editor of both Projects", async () => {
	const appId = await seedReview();
	await h.seedProjectMember(OWNER, DESTINATION, "owner");
	let pending: Promise<unknown> | undefined;
	try {
		await h.withTransaction(async (tx) => {
			expect(
				await commitAppProjectMoveInTransaction(
					tx,
					{
						appId,
						expectedFromProjectId: SOURCE,
						toProjectId: DESTINATION,
						actorUserId: OWNER,
						assetIdMap: new Map(),
					},
					{ batchId: crypto.randomUUID() },
				),
			).toEqual({ kind: "moved" });
			await sql`
				UPDATE cases SET properties = jsonb_build_object('old_name', 'Destination only')
				WHERE app_id = ${appId} AND project_id = ${DESTINATION}
			`.execute(tx);
			// The first membership read can still see the old Project. Wait
			// until the review is waiting on this move's app-row lock.
			pending = Promise.allSettled([
				conversionImpactAction({ appId, ...conversion }),
			]);
			await expect
				.poll(
					async () => {
						await sql`SELECT pg_stat_clear_snapshot()`.execute(tx);
						const blocked = await sql<{ waiting: boolean }>`
					SELECT EXISTS (
						SELECT FROM pg_stat_activity WHERE datname = current_database()
						AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
					) AS waiting
				`.execute(tx);
						return blocked.rows[0]?.waiting;
					},
					{ timeout: 5000 },
				)
				.toBe(true);
		});
	} finally {
		await pending;
	}
	expect(await pending).toEqual([{ status: "fulfilled", value: unavailable }]);

	const tool = (projectId: string) =>
		readToolConversionImpact(
			{ appId, projectId, actorUserId: OWNER },
			conversion,
		);
	await expect(tool(SOURCE)).rejects.toBeInstanceOf(CommitReauthError);
	await expect(tool(DESTINATION)).resolves.toMatchObject({
		totalWithValue: 2,
		samples: ["Destination only", "Destination only"],
	});
});

it("makes a rename review of a missing, foreign or deleted app indistinguishable", async () => {
	const appId = await seedReview();
	const review = (id: string) =>
		preflightCasePropertyRenamesAction({
			appId: id,
			renames: [{ caseType: "patient", from: "old_name", to: "new_name" }],
		});
	await expect(review(appId)).resolves.toMatchObject({
		kind: "ok",
		report: { renamedRows: 2 },
	});
	const missing = await review(crypto.randomUUID());
	expect(missing).toEqual({ kind: "not-found" });
	await h.removeProjectMember(VIEWER, SOURCE);
	await expect(review(appId)).resolves.toEqual(missing);
	await h.seedProjectMember(VIEWER, SOURCE, "viewer");
	await softDeleteApp(appId, OWNER);
	await expect(review(appId)).resolves.toEqual(missing);
});
