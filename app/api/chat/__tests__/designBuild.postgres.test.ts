import { insertThreadFixture } from "@/__tests__/helpers/threadFixture";
import { readOrchestrationHead } from "@/lib/agent/build/orchestratorState";
import { deriveInterruptedMaterializedBuildStage } from "@/lib/agent/build/progress";
import { commitThreadInputPause } from "@/lib/chat/threadInputRounds";
import { refundStaleGeneration } from "@/lib/db/credits";
import { loadThread } from "@/lib/db/threads";
import { threadMessagesSql } from "@/lib/db/threadTranscript";
/**
 * The design-session build turn against a real Postgres testcontainer: the
 * wire and lifecycle pins for the chat POST that starts (or continues) a
 * build WITHOUT an early app row.
 *
 * A fresh build creates + claims a design session in one gated transaction
 * and runs the BUILD ORCHESTRATOR — never the SA — so the orchestrator is
 * mocked at its module seam (the real one drives the design pipeline's live
 * model calls) and everything else is real code against the real schema:
 * session creation + claim + reservation, the durable chunk log, the
 * session-targeted thread, run finalization per outcome, and the
 * completed-build finishing order (settle → `data-done`).
 *
 * The wire this pins is the cutover's client contract: the early
 * `data-app-id` frame is GONE; `data-design-session` announces the turn's
 * scope (null `materializedAppId` while no app exists), and the strict
 * `data-app-materialized` receipt lands only when the first meaningful
 * workflow commits — always before `data-done`.
 */

import type { Kysely } from "kysely";
import { beforeEach, describe, expect, it as test, vi } from "vitest";
import { readMaterializedGenesisReceipt } from "@/lib/agent/change-set/materializeGenesis";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { completeAndSettleRun, loadApp } from "@/lib/db/apps";
import { CREDITS_PER_BUILD } from "@/lib/db/creditPolicy";
import {
	createAndClaimDesignSessionRun,
	loadDesignSession,
} from "@/lib/db/designSessions";
import { getCurrentPeriod } from "@/lib/db/period";
import type { AppDatabase } from "@/lib/db/pg";
import { materializeDesignFixture } from "./materializeDesignFixture";

const {
	resolveOpenAIKeyMock,
	createSolutionsArchitectMock,
	runBuildOrchestrationMock,
} = vi.hoisted(() => ({
	resolveOpenAIKeyMock: vi.fn(),
	createSolutionsArchitectMock: vi.fn(),
	runBuildOrchestrationMock:
		vi.fn<
			typeof import("@/lib/agent/build/orchestrator").runBuildOrchestration
		>(),
}));

vi.mock("@/lib/auth-utils", () => ({
	resolveOpenAIKey: resolveOpenAIKeyMock,
}));

vi.mock("@/lib/agent", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/agent")>()),
	createSolutionsArchitect: createSolutionsArchitectMock,
}));
vi.mock("@/lib/agent/build/orchestrator", () => ({
	runBuildOrchestration: runBuildOrchestrationMock,
}));

vi.mock("@/lib/chat/threadInputRounds", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/chat/threadInputRounds")>();
	return {
		...actual,
		commitThreadInputPause: vi.fn(actual.commitThreadInputPause),
	};
});

const { POST: originalPOST } = await import("../route");
const responses = new Set<Response>();
const bodies = new Set<Promise<string>>();
function it(name: string, run: () => Promise<void>, timeout = 30_000): void {
	test(
		name,
		async () => {
			try {
				await run();
			} finally {
				for (const response of responses) {
					if (!response.bodyUsed) bodies.add(response.text());
				}
				await Promise.all(bodies);
				responses.clear();
				bodies.clear();
			}
		},
		timeout,
	);
}
async function POST(request: Request): Promise<Response> {
	const response = await originalPOST(request);
	responses.add(response);
	return response;
}
function responseText(response: Response): Promise<string> {
	const body = response.text();
	bodies.add(body);
	return body;
}

const USER = "user-design-1";
const PROJECT = "project-design-1";
const THREAD = "thread-design-1";

const h = setupAppStateTestDb("chat_designbuild_", {
	authSchema: "migrated",
	poolMax: 4,
});

let appDb: Kysely<AppDatabase>;

function buildRequest(args: { designSessionId?: string } = {}): Request {
	return new Request("http://localhost/api/chat", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			threadId: THREAD,
			expectedProjectId: PROJECT,
			...(args.designSessionId
				? { designSessionId: args.designSessionId }
				: {}),
			messages: [
				{
					id: "u1",
					role: "user",
					parts: [{ type: "text", text: "build me a case tracking app" }],
				},
			],
		}),
	});
}

/** The wire, parsed into its SSE data payloads. */
function wireChunks(wire: string): { type: string; data?: unknown }[] {
	return wire
		.split("\n")
		.filter((line) => line.startsWith("data: {"))
		.map((line) => JSON.parse(line.slice("data: ".length)));
}

async function sessionRow() {
	return appDb
		.selectFrom("design_sessions")
		.selectAll()
		.where("owner_user_id", "=", USER)
		.executeTakeFirstOrThrow();
}

async function threadRow() {
	return appDb
		.selectFrom("threads")
		.select([
			"app_id",
			"design_session_id",
			"thread_type",
			"active_stream_id",
			"active_holder_nonce",
			"input_round",
			threadMessagesSql().as("messages"),
		])
		.where("thread_id", "=", THREAD)
		.executeTakeFirstOrThrow();
}

beforeEach(async () => {
	appDb = h.db();
	await h.seedProjectMember(USER, PROJECT);

	resolveOpenAIKeyMock.mockReset();
	createSolutionsArchitectMock.mockReset();
	runBuildOrchestrationMock.mockReset();
	runBuildOrchestrationMock.mockRejectedValue(
		new Error("runBuildOrchestration invoked without a per-test configuration"),
	);

	resolveOpenAIKeyMock.mockResolvedValue({
		ok: true,
		apiKey: "test-key",
		session: { user: { id: USER } },
	});

	await appDb
		.insertInto("credit_months")
		.values({
			user_id: USER,
			period: getCurrentPeriod(),
			allowance: 1_000,
			consumed: 0,
			bonus: 0,
			updated_at: new Date().toISOString(),
		})
		.execute();
});

describe("design-session build turns", () => {
	it("reconciles an answer only with the authorized thread and exact session binding", async () => {
		const foreign = await h.seedApp({
			id: "foreign",
			owner: "other",
			project_id: "other-project",
			status: "complete",
		});
		const own = await h.seedApp({
			id: "own",
			owner: USER,
			project_id: PROJECT,
			status: "complete",
		});
		const draft = await h.seedDesignSession({
			owner_user_id: USER,
			project_id: PROJECT,
		});
		const bound = await h.seedDesignSession({
			owner_user_id: USER,
			project_id: PROJECT,
			app_id: own,
			state: "materialized",
		});
		const inputRound = {
			id: "actual",
			kind: "questions",
			assistantMessageId: "assistant",
			toolCallIds: ["question"],
			state: "pending",
			acceptedStreamId: null,
		};
		for (const [threadId, appId, designSessionId] of [
			["foreign-thread", foreign, null],
			["own-thread", own, null],
			["bound-thread", null, bound],
			["draft-thread", null, draft],
		] as const) {
			await insertThreadFixture(appDb, {
				thread_id: threadId,
				app_id: appId,
				design_session_id: designSessionId,
				thread_type: "build",
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				summary: "Waiting",
				run_id: "run",
				active_stream_id: `${threadId}-stream`,
				active_holder_nonce: crypto.randomUUID(),
				input_round: JSON.stringify(inputRound),
				messages: "[]",
			});
		}
		const state = async () => ({
			apps: await appDb.selectFrom("apps").selectAll().orderBy("id").execute(),
			designs: await appDb
				.selectFrom("design_sessions")
				.selectAll()
				.orderBy("id")
				.execute(),
			threads: await appDb
				.selectFrom("threads")
				.selectAll()
				.select(threadMessagesSql().as("messages"))
				.orderBy("thread_id")
				.execute(),
		});
		const before = await state();
		const answer = (
			threadId: string,
			appId?: string,
			designSessionId?: string,
		) =>
			POST(
				new Request("http://localhost/api/chat", {
					method: "POST",
					body: JSON.stringify({
						threadId,
						appId,
						designSessionId,
						runId: "run",
						holderNonce: crypto.randomUUID(),
						inputRoundId: "previous",
						messages: [
							{
								id: "u",
								role: "user",
								parts: [{ type: "text", text: "Continue" }],
							},
						],
					}),
				}),
			);
		for (const [threadId, appId, designSessionId] of [
			["unused-thread", own, bound],
			["unused-thread", own, undefined],
			["foreign-thread", foreign, draft],
			["foreign-thread", foreign, bound],
			["foreign-thread", own, bound],
			["foreign-thread", foreign, undefined],
			["own-thread", own, bound],
			["bound-thread", foreign, bound],
			["bound-thread", own, undefined],
			["draft-thread", own, draft],
		] as const) {
			const denied = await answer(threadId, appId, designSessionId);
			expect(denied.status).toBe(404);
			expect(await denied.json()).toEqual({
				error: "App not found",
				type: "not_found",
			});
		}
		for (const [threadId, appId, designSessionId] of [
			["own-thread", own, undefined],
			["bound-thread", own, bound],
			["bound-thread", undefined, bound],
			["draft-thread", undefined, draft],
		] as const) {
			const stale = await answer(threadId, appId, designSessionId);
			expect(stale.status).toBe(409);
			expect(await stale.json()).toEqual({
				code: "input_round_stale",
				threadId,
				inputRound,
				activeStreamId: `${threadId}-stream`,
			});
		}
		expect(await state()).toEqual(before);
		expect(await h.readConsumed(USER, getCurrentPeriod())).toBe(0);
		expect(runBuildOrchestrationMock).not.toHaveBeenCalled();
		expect(createSolutionsArchitectMock).not.toHaveBeenCalled();
	});

	it("hides an unmaterialized session from Project co-members before touching its thread", async () => {
		runBuildOrchestrationMock.mockImplementation(async (args) => {
			args.meter?.track({ inputTokens: 10, outputTokens: 5 });
			args.writer.write({ type: "start", messageId: args.responseMessageId });
			args.writer.write({ type: "start-step" });
			args.writer.write({ type: "text-start", id: "owner-private" });
			args.writer.write({
				type: "text-delta",
				id: "owner-private",
				delta: "Designing your app.",
			});
			args.writer.write({ type: "text-end", id: "owner-private" });
			args.writer.write({ type: "finish-step" });
			args.writer.write({ type: "finish" });
			return {
				kind: "awaiting-input",
				pause: {
					kind: "message",
					origin: args.responseMessageId,
					orchestration: {
						expectedHead: await readOrchestrationHead(args.designSessionId),
						state: { kind: "awaiting-input" },
					},
					toolCallIds: [],
				},
			};
		});
		const first = await POST(buildRequest());
		expect(first.status).toBe(200);
		await responseText(first);
		const before = await threadRow();

		await h.seedProjectMember("other-project-member", PROJECT);
		const otherSession = await createAndClaimDesignSessionRun({
			actorUserId: "other-project-member",
			projectId: PROJECT,
			runId: "other-owner-run",
			cost: CREDITS_PER_BUILD,
		});

		/* A private-session denial and a cross-target thread are indistinguishable. */
		const denied = await POST(
			buildRequest({
				designSessionId: otherSession.designSessionId,
			}),
		);
		expect(denied.status).toBe(404);
		expect(await denied.json()).toEqual({
			error: "App not found",
			type: "not_found",
		});
		const after = await threadRow();
		expect(after.messages).toEqual(before.messages);
		expect(runBuildOrchestrationMock).toHaveBeenCalledTimes(1);
	}, 30_000);

	it("creates + claims a session pre-stream, announces it on the wire, and pauses holding the reservation", async () => {
		runBuildOrchestrationMock.mockImplementation(async (args) => {
			/* A real pipeline meters its model calls; the paused hold survives
			 * flush because the run earned its cost. */
			args.meter?.track({ inputTokens: 100, outputTokens: 50 });
			args.writer.write({ type: "start", messageId: args.responseMessageId });
			args.writer.write({ type: "start-step" });
			args.writer.write({ type: "text-start", id: "n1" });
			args.writer.write({
				type: "text-delta",
				id: "n1",
				delta: "Designing your app.",
			});
			args.writer.write({ type: "text-end", id: "n1" });
			args.writer.write({ type: "finish-step" });
			args.writer.write({ type: "finish" });
			return {
				kind: "awaiting-input",
				pause: {
					kind: "message",
					origin: args.responseMessageId,
					orchestration: {
						expectedHead: await readOrchestrationHead(args.designSessionId),
						state: { kind: "awaiting-input" },
					},
					toolCallIds: [],
				},
			};
		});

		const response = await POST(buildRequest());
		expect(response.status).toBe(200);
		const streamId = response.headers.get("x-workflow-run-id");
		const wire = await responseText(response);
		const chunks = wireChunks(wire);

		/* The session exists with this run's claim + reservation intact (a
		 * paused round keeps its hold for the answering POST). */
		const session = await sessionRow();
		expect(session.state).toBe("active");
		expect(session.mode).toBe("build");
		expect(session.project_id).toBe(PROJECT);
		expect(session.proposed_app_id).not.toBeNull();
		expect(session.app_id).toBeNull();
		expect(session.run_id).not.toBeNull();
		expect(session.res_reserved).toBe(CREDITS_PER_BUILD);
		expect(session.res_settled).toBe(false);
		expect(session.awaiting_input).toBe(true);

		/* The orchestrator received the session's exact scope, pre-app. */
		expect(runBuildOrchestrationMock).toHaveBeenCalledTimes(1);
		expect(runBuildOrchestrationMock.mock.calls[0]?.[0]).toMatchObject({
			threadTarget: { kind: "design-session", designSessionId: session.id },
			designSessionId: session.id,
			proposedAppId: session.proposed_app_id,
			projectId: PROJECT,
			materializedAppId: null,
			threadId: THREAD,
		});
		expect(createSolutionsArchitectMock).not.toHaveBeenCalled();

		/* The wire announces the design scope — and never an app id. */
		const announce = chunks.find((c) => c.type === "data-design-session");
		expect(announce?.data).toEqual({
			designSessionId: session.id,
			materializedAppId: null,
		});
		expect(chunks.some((c) => c.type === "data-app-id")).toBe(false);
		expect(chunks.some((c) => c.type === "data-app-materialized")).toBe(false);
		expect(wire).toContain("Designing your app.");

		/* The thread is session-targeted; the pause retires the stream marker
		 * (the round is complete) but RETAINS the holder nonce — the paused
		 * run's continuation capability for the answering POST. */
		expect(streamId).toBeTruthy();
		const thread = await threadRow();
		expect(thread.design_session_id).toBe(session.id);
		expect(thread.app_id).toBeNull();
		expect(thread.thread_type).toBe("build");
		expect(thread.active_stream_id).toBeNull();
		expect(thread.active_holder_nonce).not.toBeNull();

		/* The run summary books against the session at the build shape. */
		const summary = await appDb
			.selectFrom("run_summaries")
			.select(["app_id", "design_session_id", "prompt_mode", "app_ready"])
			.executeTakeFirstOrThrow();
		expect(summary).toEqual({
			app_id: null,
			design_session_id: session.id,
			prompt_mode: "build",
			app_ready: false,
		});

		// A new typed answer replaces this live hold. Its net charge is
		// affordable even when the unreserved balance is below the edit rate.
		await appDb
			.updateTable("credit_months")
			.set({ allowance: CREDITS_PER_BUILD + 4 })
			.where("user_id", "=", USER)
			.execute();
		const reply = await POST(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					threadId: THREAD,
					designSessionId: session.id,
					runId: session.run_id,
					holderNonce: thread.active_holder_nonce,
					inputRoundId: thread.input_round?.id,
					messages: [
						...(thread.messages as unknown[]),
						{
							id: "follow-up",
							role: "user",
							parts: [{ type: "text", text: "Record clinic attendance." }],
						},
					],
				}),
			}),
		);
		expect(reply.status).toBe(200);
		await responseText(reply);
		expect(runBuildOrchestrationMock).toHaveBeenCalledTimes(2);
		expect((await sessionRow()).run_holder_nonce).not.toBe(
			thread.active_holder_nonce,
		);
		expect(await h.readConsumed(USER, getCurrentPeriod())).toBe(
			CREDITS_PER_BUILD,
		);
	}, 30_000);

	it("a failed pre-app outcome settles + refunds the session hold and claws the turn back", async () => {
		runBuildOrchestrationMock.mockImplementation(async (args) => {
			args.writer.write({ type: "start", messageId: args.responseMessageId });
			args.writer.write({ type: "finish" });
			return {
				kind: "failed",
				errorType: "internal",
				message: "The design pipeline could not produce a reviewed plan.",
				recoverable: true,
				appId: null,
			};
		});

		const response = await POST(buildRequest());
		expect(response.status).toBe(200);
		const wire = await responseText(response);
		const chunks = wireChunks(wire);

		/* The session survives (recoverable scope), its hold settled and the
		 * charge refunded — no app row was ever minted. */
		const session = await sessionRow();
		expect(session.state).toBe("active");
		/* The failed run's terminal writer releases the whole authority tuple —
		 * holder and marker leave together. */
		expect(session.run_id).toBeNull();
		expect(session.res_settled).toBeNull();
		expect(session.res_reserved).toBeNull();
		expect(session.last_error_type).toBe("internal");
		const apps = await appDb.selectFrom("apps").select("id").execute();
		expect(apps).toHaveLength(0);
		const credit = await appDb
			.selectFrom("credit_months")
			.select("consumed")
			.where("user_id", "=", USER)
			.executeTakeFirstOrThrow();
		expect(credit.consumed).toBe(0);
		expect(
			chunks.find((c) => c.type === "data-credit-refund")?.data,
		).toMatchObject({ amount: CREDITS_PER_BUILD });
		expect(wire).toContain('"type":"internal"');

		/* The failed turn clawed back to its pre-run state. */
		const thread = await threadRow();
		expect(thread.active_stream_id).toBeNull();
		expect((thread.messages as { role: string }[]).map((m) => m.role)).toEqual([
			"user",
		]);
	}, 30_000);

	it("a pre-app orchestration throw refunds the session hold and signals the refund", async () => {
		runBuildOrchestrationMock.mockImplementation(async (args) => {
			args.writer.write({ type: "start", messageId: args.responseMessageId });
			throw new Error("orchestration infrastructure fault");
		});

		const response = await POST(buildRequest());
		expect(response.status).toBe(200);
		const wire = await responseText(response);
		const chunks = wireChunks(wire);

		/* Same settle + refund as the typed failed outcome — and the same
		 * on-wire reassurance. The throw arm used to refund server-side but
		 * never emit `data-credit-refund`, so the person saw only the error
		 * and reasonably believed they paid for the turn that threw. */
		const session = await sessionRow();
		expect(session.state).toBe("active");
		expect(session.run_id).toBeNull();
		expect(session.res_settled).toBeNull();
		expect(session.res_reserved).toBeNull();
		const credit = await appDb
			.selectFrom("credit_months")
			.select("consumed")
			.where("user_id", "=", USER)
			.executeTakeFirstOrThrow();
		expect(credit.consumed).toBe(0);
		expect(
			chunks.find((c) => c.type === "data-credit-refund")?.data,
		).toMatchObject({ amount: CREDITS_PER_BUILD });
		expect(wire).toContain('"type":"internal"');
	}, 30_000);

	it("does not reconnect or promise a refund when neither pause nor cleanup commits", async () => {
		runBuildOrchestrationMock.mockImplementationOnce(async (args) => {
			// The turn owns a durable marker. Fail every terminal transition
			// on that row while leaving the chunk log and lease accessible.
			await h
				.pool()
				.query(`ALTER TABLE threads ADD CONSTRAINT keep_active_stream
				CHECK (active_stream_id IS NOT NULL) NOT VALID`);
			args.meter?.track({ inputTokens: 100, outputTokens: 50 });
			args.writer.write({ type: "start", messageId: args.responseMessageId });
			args.writer.write({ type: "start-step" });
			args.writer.write({ type: "text-start", id: "draft" });
			args.writer.write({
				type: "text-delta",
				id: "draft",
				delta: "Which workflow should come first?",
			});
			args.writer.write({ type: "text-end", id: "draft" });
			args.writer.write({ type: "finish-step" });
			args.writer.write({ type: "finish" });
			return {
				kind: "awaiting-input",
				pause: {
					kind: "message",
					origin: args.responseMessageId,
					toolCallIds: [],
					orchestration: {
						expectedHead: await readOrchestrationHead(args.designSessionId),
						state: { kind: "awaiting-input" },
					},
				},
			};
		});
		const response = await POST(buildRequest());
		const wire = await responseText(response);
		expect(wire).toContain("Nova couldn't confirm this pause");
		expect(wire).not.toContain('"type":"data-input-round-reconciliation"');
		expect(wire).not.toContain('"type":"data-credit-refund"');
		expect(wire).not.toContain('"type":"data-input-round"');
		const session = await sessionRow();
		expect(session.run_id).not.toBeNull();
		expect(await h.readConsumed(USER, getCurrentPeriod())).toBe(
			CREDITS_PER_BUILD,
		);
		expect((await threadRow()).active_stream_id).toBe(
			response.headers.get("x-workflow-run-id"),
		);
		const loaded = await loadThread(
			{ kind: "design-session", designSessionId: session.id },
			THREAD,
			USER,
		);
		expect(loaded?.active_stream_id).toBeNull();
		expect(loaded?.resume_interrupted).toBeUndefined();
		expect(loaded?.recovery_pending).toBe(true);
		expect(loaded?.holder_nonce).toBeUndefined();
		await appDb
			.updateTable("design_sessions")
			.set({ run_lease_expires_at: new Date(0) })
			.where("id", "=", session.id)
			.execute();
		const expired = await loadThread(
			{ kind: "design-session", designSessionId: session.id },
			THREAD,
			USER,
		);
		expect(expired?.recovery_pending).toBeUndefined();
		expect(expired?.resume_interrupted).toBe(true);
		// A later lease on the same target must neither block navigation
		// nor reconnect this failed thread, even if the run id was reused.
		await appDb
			.updateTable("design_sessions")
			.set({
				run_holder_nonce: crypto.randomUUID(),
				run_lease_expires_at: new Date(Date.now() + 60_000),
			})
			.where("id", "=", session.id)
			.execute();
		const superseded = await loadThread(
			{ kind: "design-session", designSessionId: session.id },
			THREAD,
			USER,
		);
		expect(superseded?.active_stream_id).toBeNull();
		expect(superseded?.recovery_pending).toBeUndefined();
		expect(superseded?.resume_interrupted).toBeUndefined();
		expect(superseded?.holder_nonce).toBeUndefined();
	});

	for (const materialize of [false, true]) {
		it(`does not settle an accepted free answer on a lost pause acknowledgement ${materialize ? "after" : "before"} first save`, async () => {
			// Spend the entire balance on this build. The answering tab has
			// zero available credits and inherits the same reserved run.
			await appDb
				.updateTable("credit_months")
				.set({ allowance: CREDITS_PER_BUILD })
				.where("user_id", "=", USER)
				.execute();
			const answered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const answeringTab: { response?: Response; body?: Promise<string> } = {};
			const actual = await vi.importActual<
				typeof import("@/lib/chat/threadInputRounds")
			>("@/lib/chat/threadInputRounds");
			vi.mocked(commitThreadInputPause).mockImplementationOnce(async (args) => {
				const round = await actual.commitThreadInputPause(args);
				// A second tab reloaded the committed pause before this server
				// received its acknowledgement. Admit its real answer first.
				const thread = await loadThread(args.target, THREAD, USER);
				if (!thread?.holder_nonce) throw new Error("Missing paused holder");
				const session = await sessionRow();
				answeringTab.response = await POST(
					new Request("http://localhost/api/chat", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							threadId: THREAD,
							designSessionId: session.id,
							appId: session.app_id ?? undefined,
							runId: thread.run_id,
							holderNonce: thread.holder_nonce,
							inputRoundId: round.id,
							// An older client may forward its renewal options to the
							// automatic answer. The live invitation still rides free.
							...(materialize && {
								redrive: true,
								expiredBuildPauseId: "a".repeat(64),
							}),
							messages: thread.messages.map((message) => ({
								...message,
								parts: message.parts.map((part) =>
									part.type === "tool-askQuestions"
										? {
												...part,
												state: "output-available",
												output: { "0": "A nurse" },
											}
										: part,
								),
							})),
						}),
					}),
				);
				answeringTab.body = responseText(answeringTab.response);
				await Promise.race([answered.promise, answeringTab.body]);
				throw new Error("Lost acknowledgement after committing the pause");
			});
			runBuildOrchestrationMock
				.mockImplementationOnce(async (args) => {
					args.meter?.track({ inputTokens: 100, outputTokens: 50 });
					args.writer.write({
						type: "start",
						messageId: args.responseMessageId,
					});
					if (materialize) {
						const receipt = await materializeDesignFixture({
							actorUserId: USER,
							projectId: PROJECT,
							appId: args.proposedAppId,
							runId: args.runId,
							holderNonce: args.holderNonce,
							designSessionId: args.designSessionId,
						});
						args.writer.write({
							type: "data-app-materialized",
							data: receipt,
							transient: true,
						});
					}
					args.writer.write({ type: "start-step" });
					args.writer.write({
						type: "tool-input-available",
						toolName: "askQuestions",
						toolCallId: "visit-role",
						input: {
							header: "Visit",
							questions: [{ question: "Who visits?", options: [] }],
						},
					});
					args.writer.write({ type: "finish-step" });
					args.writer.write({ type: "finish" });
					return {
						kind: "awaiting-input",
						pause: {
							kind: "questions",
							origin: "visit-role",
							toolCallIds: ["visit-role"],
							orchestration: {
								expectedHead: await readOrchestrationHead(args.designSessionId),
								state: { kind: "awaiting-input" },
							},
						},
					};
				})
				.mockImplementationOnce(async (args) => {
					args.writer.write({
						type: "start",
						messageId: args.responseMessageId,
					});
					answered.resolve();
					await release.promise;
					args.writer.write({ type: "start-step" });
					args.writer.write({ type: "text-start", id: "next" });
					args.writer.write({
						type: "text-delta",
						id: "next",
						delta: "Which forms should the nurse use?",
					});
					args.writer.write({ type: "text-end", id: "next" });
					args.writer.write({ type: "finish-step" });
					args.writer.write({ type: "finish" });
					return {
						kind: "awaiting-input",
						pause: {
							kind: "message",
							origin: "next",
							toolCallIds: [],
							orchestration: {
								expectedHead: await readOrchestrationHead(args.designSessionId),
								state: { kind: "awaiting-input" },
							},
						},
					};
				});
			try {
				const wire = await responseText(await POST(buildRequest()));
				expect(answeringTab.response?.status).toBe(200);
				expect(wire).toContain('"type":"data-input-round-reconciliation"');
				expect(wire).not.toContain('"type":"data-credit-refund"');
				expect(wire).not.toContain('"type":"data-input-round"');
				const [initial] = runBuildOrchestrationMock.mock.calls[0];
				const [answer] = runBuildOrchestrationMock.mock.calls[1];
				expect(answer).toMatchObject({
					runId: initial.runId,
					holderNonce: initial.holderNonce,
				});
				expect(answer.streamId).not.toBe(initial.streamId);
				const session = await sessionRow();
				const holder = materialize
					? await appDb
							.selectFrom("apps")
							.selectAll()
							.where("id", "=", initial.proposedAppId)
							.executeTakeFirstOrThrow()
					: session;
				expect(holder).toMatchObject({
					run_id: initial.runId,
					run_holder_nonce: initial.holderNonce,
					awaiting_input: false,
					res_settled: false,
				});
				if (materialize)
					expect(holder).toMatchObject({
						status: "generating",
						error_type: null,
					});
				expect(
					await loadThread(initial.threadTarget, THREAD, USER),
				).toMatchObject({
					active_stream_id: answer.streamId,
					holder_nonce: answer.holderNonce,
					input_round: { state: "consumed", acceptedStreamId: answer.streamId },
				});
				expect(await h.readConsumed(USER, getCurrentPeriod())).toBe(
					CREDITS_PER_BUILD,
				);
			} finally {
				release.resolve();
				await answeringTab.body;
			}
			expect(await answeringTab.body).toContain('"kind":"message"');
			expect(await h.readConsumed(USER, getCurrentPeriod())).toBe(
				CREDITS_PER_BUILD,
			);
		});
	}

	for (const revoked of [false, true]) {
		it(
			revoked
				? "refunds the app and publishes no round when edit is lost between first save and pause"
				: "pauses the transferred app holder on the first save while keeping the session transcript",
			async () => {
				runBuildOrchestrationMock.mockImplementation(async (args) => {
					args.meter?.track({ inputTokens: 100, outputTokens: 50 });
					args.writer.write({
						type: "start",
						messageId: args.responseMessageId,
					});
					const receipt = await materializeDesignFixture({
						actorUserId: USER,
						projectId: PROJECT,
						appId: args.proposedAppId,
						runId: args.runId,
						holderNonce: args.holderNonce,
						designSessionId: args.designSessionId,
					});
					args.writer.write({
						type: "data-app-materialized",
						data: receipt,
						transient: true,
					});
					args.writer.write({ type: "start-step" });
					args.writer.write({ type: "text-start", id: "more" });
					args.writer.write({
						type: "text-delta",
						id: "more",
						delta: "What else should the visit record?",
					});
					args.writer.write({ type: "text-end", id: "more" });
					args.writer.write({ type: "finish-step" });
					args.writer.write({ type: "finish" });
					if (revoked) await h.seedProjectMember(USER, PROJECT, "viewer");
					return {
						kind: "awaiting-input",
						pause: {
							kind: "message",
							origin: args.responseMessageId,
							toolCallIds: [],
							orchestration: {
								expectedHead: await readOrchestrationHead(args.designSessionId),
								state: { kind: "awaiting-input" },
							},
						},
					};
				});
				const response = await POST(buildRequest());
				expect(response.status).toBe(200);
				const wire = await responseText(response);
				const frames = wireChunks(wire);
				const session = await sessionRow();
				expect(session).toMatchObject({
					state: "materialized",
					run_id: null,
					run_holder_nonce: null,
					res_settled: null,
					awaiting_input: false,
				});
				const app = await appDb
					.selectFrom("apps")
					.selectAll()
					.where("id", "=", session.app_id ?? "")
					.executeTakeFirstOrThrow();
				const thread = await appDb
					.selectFrom("threads")
					.select([
						"input_round",
						"active_stream_id",
						"active_holder_nonce",
						"design_session_id",
						"app_id",
					])
					.where("thread_id", "=", THREAD)
					.executeTakeFirstOrThrow();
				expect(thread).toMatchObject({
					app_id: null,
					design_session_id: session.id,
					active_stream_id: null,
				});
				const credit = await appDb
					.selectFrom("credit_months")
					.select("consumed")
					.where("user_id", "=", USER)
					.executeTakeFirstOrThrow();
				const head = await readOrchestrationHead(session.id);
				const rounds = frames.filter(
					(frame) => frame.type === "data-input-round",
				);
				const refunds = frames.filter(
					(frame) => frame.type === "data-credit-refund",
				);
				if (revoked) {
					expect(wire).toContain('"type":"access_revoked"');
					expect(app).toMatchObject({
						status: "error",
						error_type: "access_revoked",
						awaiting_input: false,
						res_settled: true,
					});
					expect(thread.input_round).toBeNull();
					expect(head?.state.kind).not.toBe("awaiting-input");
					expect(rounds).toHaveLength(0);
					expect(refunds).toHaveLength(1);
					expect(credit.consumed).toBe(0);
					return;
				}
				const [args] = runBuildOrchestrationMock.mock.calls[0];
				expect(app).toMatchObject({
					status: "generating",
					run_id: args.runId,
					run_holder_nonce: args.holderNonce,
					awaiting_input: true,
					res_reserved: CREDITS_PER_BUILD,
					res_settled: false,
				});
				expect(thread.active_holder_nonce).toBe(args.holderNonce);
				expect(thread.input_round).toMatchObject({
					kind: "message",
					state: "pending",
					assistantMessageId: args.responseMessageId,
				});
				expect(rounds.map((frame) => frame.data)).toEqual([
					{ round: thread.input_round },
				]);
				expect(head?.state.kind).toBe("awaiting-input");
				expect(refunds).toHaveLength(0);
				expect(credit.consumed).toBe(CREDITS_PER_BUILD);
				expect(
					await loadThread({ kind: "app", appId: app.id }, THREAD, USER),
				).toMatchObject({
					design_session_id: session.id,
					run_paused: true,
					holder_nonce: args.holderNonce,
					input_round: thread.input_round,
				});

				// The reaper keeps the orchestration checkpoint but retires the
				// invitation. Reopening must offer Resume, never a dead answer.
				await appDb
					.updateTable("apps")
					.set({ updated_at: new Date(0) })
					.where("id", "=", app.id)
					.execute();
				expect(
					await refundStaleGeneration(app.id, {
						mode: "build",
						runId: args.runId,
						nonce: args.holderNonce,
					}),
				).toBe("reaped");
				const reopened = await loadThread(
					{ kind: "app", appId: app.id },
					THREAD,
					USER,
				);
				expect(reopened).toMatchObject({
					input_round: null,
					active_stream_id: null,
					expired_build_pause: { kind: "message", id: expect.any(String) },
				});
				expect(reopened?.holder_nonce).toBeUndefined();
				const saved = await loadDesignSession(session.id);
				if (!saved) throw new Error("Materialized design disappeared");
				expect(
					deriveInterruptedMaterializedBuildStage(
						saved,
						await readOrchestrationHead(session.id),
					),
				).toBe("incomplete");
				expect(await h.readConsumed(USER, getCurrentPeriod())).toBe(0);
				if (!reopened?.expired_build_pause)
					throw new Error("Missing recovery checkpoint");
				const restart = (id: string) =>
					POST(
						new Request("http://localhost/api/chat", {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({
								appId: app.id,
								designSessionId: session.id,
								threadId: THREAD,
								expiredBuildPauseId: reopened.expired_build_pause?.id,
								messages: [
									...reopened.messages,
									{
										id,
										role: "user",
										parts: [
											{
												type: "text",
												text: "Please continue building the app.",
											},
										],
									},
								],
							}),
						}),
					);
				const stale = async (id: string) => {
					const rejected = await restart(id);
					expect(rejected.status).toBe(409);
					expect(await rejected.json()).toMatchObject({
						code: "input_round_stale",
						threadId: THREAD,
					});
				};
				const release = Promise.withResolvers<void>();
				runBuildOrchestrationMock.mockImplementationOnce(async (next) => {
					await release.promise;
					next.writer.write({
						type: "start",
						messageId: next.responseMessageId,
					});
					next.writer.write({ type: "start-step" });
					next.writer.write({ type: "text-start", id: "checkpoint" });
					next.writer.write({
						type: "text-delta",
						id: "checkpoint",
						delta: "Review paused.",
					});
					next.writer.write({ type: "text-end", id: "checkpoint" });
					next.writer.write({ type: "finish-step" });
					next.writer.write({ type: "finish" });
					return {
						kind: "awaiting-input",
						pause: {
							kind: "review",
							origin: next.responseMessageId,
							toolCallIds: [],
							orchestration: {
								expectedHead: await readOrchestrationHead(next.designSessionId),
								state: {
									kind: "awaiting-input",
									reviewCheckpoint: {
										reviewId: crypto.randomUUID(),
										contextId: crypto.randomUUID(),
										summaryAvailable: true,
									},
								},
							},
						},
					};
				});
				// The winner spends the balance. A stale restart still reconciles,
				// never waits behind it or turns into a new paid edit.
				await appDb
					.updateTable("credit_months")
					.set({ allowance: CREDITS_PER_BUILD })
					.where("user_id", "=", USER)
					.execute();
				const winner = await restart("winning-tab");
				const completed = responseText(winner);
				try {
					expect(winner.status).toBe(200);
					await stale("while-running");
				} finally {
					release.resolve();
					await completed;
				}
				const next = runBuildOrchestrationMock.mock.calls[1][0];
				expect(next.runId).not.toBe(args.runId);
				expect(next.holderNonce).not.toBe(args.holderNonce);
				const newerPause = await threadRow();
				expect(newerPause.input_round).toMatchObject({
					kind: "review",
					state: "pending",
				});
				await stale("while-paused-again");
				expect(await threadRow()).toEqual(newerPause);
				expect(
					await completeAndSettleRun(app.id, next.runId, next.holderNonce),
				).toBe("owned");
				await stale("after-completion");
				expect(await h.readConsumed(USER, getCurrentPeriod())).toBe(
					CREDITS_PER_BUILD,
				);
				expect(runBuildOrchestrationMock).toHaveBeenCalledTimes(2);
				expect(createSolutionsArchitectMock).not.toHaveBeenCalled();
			},
		);
	}

	it("a completed build lands data-app-materialized before data-done and settles under the transferred holder", async () => {
		runBuildOrchestrationMock.mockImplementation(async (args) => {
			args.writer.write({ type: "start", messageId: args.responseMessageId });
			const receipt = await materializeDesignFixture({
				actorUserId: USER,
				projectId: PROJECT,
				appId: args.proposedAppId,
				runId: args.runId,
				holderNonce: args.holderNonce,
				designSessionId: args.designSessionId,
			});
			args.writer.write({
				type: "data-app-materialized",
				data: receipt,
				transient: true,
			});
			const finalized = await args.finalizeCompletion({
				appId: args.proposedAppId,
				expectedSeq: 1,
				expectedHead: null,
			});
			args.writer.write({ type: "finish" });
			return {
				kind: "completed",
				appId: args.proposedAppId,
				finalSeq: 1,
				finalBlueprint: finalized.blueprint,
			};
		});

		const response = await POST(buildRequest());
		expect(response.status).toBe(200);
		const wire = await responseText(response);
		const chunks = wireChunks(wire);

		/* The finishing order on the wire: scope announce → materialization
		 * receipt → the final canonical snapshot. */
		const types = chunks.map((c) => c.type);
		const announceAt = types.indexOf("data-design-session");
		const materializedAt = types.indexOf("data-app-materialized");
		const doneAt = types.indexOf("data-done");
		expect(announceAt).toBeGreaterThanOrEqual(0);
		expect(materializedAt).toBeGreaterThan(announceAt);
		expect(doneAt).toBeGreaterThan(materializedAt);

		/* The transferred holder settled: app completion, the kept charge, and
		 * the terminal orchestration event committed as one final decision. */
		const session = await sessionRow();
		const app = await appDb
			.selectFrom("apps")
			.select(["id", "status", "res_settled", "run_id"])
			.where("id", "=", session.app_id ?? "")
			.executeTakeFirstOrThrow();
		const canonical = await loadApp(app.id);
		expect(canonical).not.toBeNull();
		const materialized = chunks.find(
			(chunk) => chunk.type === "data-app-materialized",
		)?.data;
		expect(materialized).toMatchObject({
			eventVersion: 1,
			designSessionId: session.id,
			appId: app.id,
			projectId: PROJECT,
			canEdit: true,
			seq: 1,
			batchId: `genesis:${app.id}`,
			blueprint: canonical?.blueprint,
		});
		const baseline = await appDb
			.selectFrom("app_change_fold_baselines")
			.select(["seq", "project_id", "snapshot_digest"])
			.where("app_id", "=", app.id)
			.executeTakeFirstOrThrow();
		expect(materialized).toMatchObject({
			seq: Number(baseline.seq),
			projectId: baseline.project_id,
		});
		const checkpoint = await appDb
			.selectFrom("authoring_checkpoints")
			.select(["change_set_id", "committed_snapshot_digest"])
			.where("app_id", "=", app.id)
			.executeTakeFirstOrThrow();
		expect(materialized).toMatchObject({
			snapshotDigest: checkpoint.committed_snapshot_digest,
		});
		expect(
			await readMaterializedGenesisReceipt({
				changeSetId: checkpoint.change_set_id,
				actorUserId: USER,
			}),
		).toEqual(materialized);
		expect(app.status).toBe("complete");
		expect(app.res_settled).toBe(true);
		const terminal = await appDb
			.selectFrom("authoring_events")
			.select(["kind", "run_id"])
			.where("design_session_id", "=", session.id)
			.orderBy("revision", "desc")
			.executeTakeFirstOrThrow();
		expect(terminal).toEqual({ kind: "finished", run_id: app.run_id });
		const credit = await appDb
			.selectFrom("credit_months")
			.select("consumed")
			.where("user_id", "=", USER)
			.executeTakeFirstOrThrow();
		expect(credit.consumed).toBe(CREDITS_PER_BUILD);

		/* The thread stays SESSION-targeted after materialization — one
		 * transcript lineage — with its marker retired by the clean finish. */
		const thread = await threadRow();
		expect(thread.design_session_id).toBe(session.id);
		expect(thread.app_id).toBeNull();
		expect(thread.active_stream_id).toBeNull();
	}, 30_000);
	it("an orchestration throw after materialization preserves the app and refunds its transferred reservation", async () => {
		runBuildOrchestrationMock.mockImplementation(async (args) => {
			args.writer.write({ type: "start", messageId: args.responseMessageId });
			const receipt = await materializeDesignFixture({
				actorUserId: USER,
				projectId: PROJECT,
				appId: args.proposedAppId,
				runId: args.runId,
				holderNonce: args.holderNonce,
				designSessionId: args.designSessionId,
			});
			args.writer.write({
				type: "data-app-materialized",
				data: receipt,
				transient: true,
			});
			throw new Error("Failure after the canonical transfer");
		});
		const response = await POST(buildRequest());
		expect(response.status).toBe(200);
		const chunks = wireChunks(await responseText(response));
		const session = await sessionRow();
		expect(session.app_id).toEqual(expect.any(String));
		const app = await appDb
			.selectFrom("apps")
			.selectAll()
			.where("id", "=", session.app_id ?? "")
			.executeTakeFirstOrThrow();
		expect(await loadApp(app.id)).not.toBeNull();
		expect(app.status).toBe("error");
		expect(app.error_type).toBe("internal");
		expect(app.res_settled).toBe(true);
		expect(app.lock_run_id).toBeNull();
		expect(session.res_settled).toBeNull();
		const credit = await appDb
			.selectFrom("credit_months")
			.select("consumed")
			.where("user_id", "=", USER)
			.executeTakeFirstOrThrow();
		expect(credit.consumed).toBe(0);
		expect(
			chunks.find((chunk) => chunk.type === "data-credit-refund")?.data,
		).toMatchObject({ amount: CREDITS_PER_BUILD });
		expect(chunks.some((chunk) => chunk.type === "data-done")).toBe(false);
		const thread = await threadRow();
		expect(thread.design_session_id).toBe(session.id);
		expect(thread.active_stream_id).toBeNull();
	});
});

it("returns an actionable attachment conflict without changing a paused claim or credits", async () => {
	runBuildOrchestrationMock.mockImplementation(async (args) => {
		args.meter?.track({ inputTokens: 10, outputTokens: 5 });
		args.writer.write({ type: "start", messageId: args.responseMessageId });
		args.writer.write({ type: "start-step" });
		args.writer.write({ type: "text-start", id: "question" });
		args.writer.write({
			type: "text-delta",
			id: "question",
			delta: "What should the app collect?",
		});
		args.writer.write({ type: "text-end", id: "question" });
		args.writer.write({ type: "finish-step" });
		args.writer.write({ type: "finish" });
		return {
			kind: "awaiting-input",
			pause: {
				kind: "message",
				origin: args.responseMessageId,
				orchestration: {
					expectedHead: await readOrchestrationHead(args.designSessionId),
					state: { kind: "awaiting-input" },
				},
				toolCallIds: [],
			},
		};
	});
	await responseText(await POST(buildRequest()));
	const before = await sessionRow();
	const thread = await threadRow();
	const credits = await appDb
		.selectFrom("credit_months")
		.selectAll()
		.where("user_id", "=", USER)
		.executeTakeFirstOrThrow();
	const assetId = "00000000-0000-4000-8000-000000000123";
	const response = await POST(
		new Request("http://localhost/api/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				designSessionId: before.id,
				threadId: THREAD,
				expectedProjectId: PROJECT,
				runId: before.run_id,
				holderNonce: before.run_holder_nonce,
				messages: [
					...(thread.messages as unknown[]),
					{
						id: "with-file",
						role: "user",
						parts: [{ type: "text", text: "Use these requirements" }],
						metadata: {
							attachments: [
								{
									assetId,
									kind: "pdf",
									filename: "requirements.pdf",
									mimeType: "application/pdf",
								},
							],
						},
					},
				],
			}),
		}),
	);
	expect(response.status).toBe(409);
	const body = await response.json();
	expect(body).toMatchObject({
		type: "attachment_unavailable",
		code: "source_not_admitted",
		error: expect.stringContaining("requirements.pdf"),
		references: [{ messageId: "with-file", assetId }],
	});
	expect(body.error).not.toContain(assetId);
	const after = await sessionRow();
	expect(after.run_id).toBe(before.run_id);
	expect(after.run_holder_nonce).toBe(before.run_holder_nonce);
	expect(after.res_reserved).toBe(before.res_reserved);
	expect(await threadRow()).toEqual(thread);
	expect(
		await appDb
			.selectFrom("credit_months")
			.selectAll()
			.where("user_id", "=", USER)
			.executeTakeFirstOrThrow(),
	).toEqual(credits);
	expect(runBuildOrchestrationMock).toHaveBeenCalledTimes(1);
});
