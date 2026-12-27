/** Source admission through the real route, Postgres lifecycle and SDK.
 * Authentication, object storage and the provider HTTP destination are controlled. */
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { withResponsesPeer } from "@/lib/agent/__tests__/responsesPeer";
import type { NovaUIMessage } from "@/lib/chat/attachmentRefs";
import {
	incomingSourceReferences,
	retrySourceMessages,
	sourceAdmissionRejectionSchema,
} from "@/lib/chat/sourceAdmission";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { COST_BACKSTOP_USD, CREDITS_PER_BUILD } from "@/lib/db/creditPolicy";
import { refundStaleDesignSessionRun } from "@/lib/db/credits";
import { claimAndReserveDesignSessionRun } from "@/lib/db/designSessions";
import { insertReadyAsset } from "@/lib/db/mediaAssets";
import { getCurrentPeriod } from "@/lib/db/period";
import { loadThread, upsertThreadTurn } from "@/lib/db/threads";
import { estimateCost, getMonthlyUsage } from "@/lib/db/usage";
import { EXTRACTOR_VERSION } from "@/lib/domain/multimedia";
import { MODEL_ROLES } from "@/lib/models";
import { ChatResponsesPeer } from "./chatResponsesPeer";
import { materializeDesignFixture } from "./materializeDesignFixture";

const {
	resolveOpenAIKey,
	requireSession,
	transport,
	readTextObject,
	writeTextObject,
	downloadAssetBytes,
} = vi.hoisted(() => ({
	resolveOpenAIKey: vi.fn(),
	requireSession: vi.fn(),
	writeTextObject: vi.fn(),
	transport: { current: undefined as typeof fetch | undefined },
	readTextObject: vi.fn(),
	downloadAssetBytes: vi.fn(),
}));
vi.mock("@/lib/auth-utils", () => ({ resolveOpenAIKey, requireSession }));
vi.mock("@/lib/storage/media", async (original) => ({
	...(await original<typeof import("@/lib/storage/media")>()),
	readTextObject,
	writeTextObject,
	deleteAsset: vi.fn(),
	downloadAssetBytes,
}));
vi.mock("@/lib/agent/openaiProvider", async (original) => {
	const actual = await original<typeof import("@/lib/agent/openaiProvider")>();
	return {
		...actual,
		createNovaOpenAI: (key: string, custom?: typeof fetch) => {
			const destination = custom ?? transport.current;
			if (!destination)
				throw new Error("Unexpected model call before source admission");
			return actual.createNovaOpenAI(key, destination);
		},
	};
});
const { POST } = await import("../route");
const { POST: prepareDocument } = await import(
	"../../media/[assetId]/extract/route"
);
const h = setupAppStateTestDb("source_admission_", {
	authSchema: "migrated",
	poolMax: 4,
});
const USER = "source-owner",
	PROJECT = "source-project",
	THREAD = "source-thread";
const ASSET = testMediaAssetId("unreadable-source");
const extract = {
	status: "failed" as "ready" | "failed" | "extracting",
	version: EXTRACTOR_VERSION,
	model: "offline",
	truncated: false,
	charCount: 14,
	extractedAt: 1,
};
const reference = {
	assetId: ASSET,
	kind: "text" as const,
	filename: "workflow.md",
	mimeType: "text/markdown",
	title: "Forged ready title",
};
const message: NovaUIMessage = {
	id: "new-request",
	role: "user",
	parts: [{ type: "text", text: "Use this workflow for household visits" }],
	metadata: { attachments: [reference] },
};

beforeEach(async () => {
	await h.seedProjectMember(USER, PROJECT, "owner");
	requireSession.mockResolvedValue({ user: { id: USER } });
	writeTextObject.mockReset();
	resolveOpenAIKey.mockResolvedValue({
		ok: true,
		apiKey: "local-only",
		session: { user: { id: USER } },
	});
	readTextObject.mockReset().mockResolvedValue("Visit workflow");
	downloadAssetBytes
		.mockReset()
		.mockRejectedValue(new Error("Object unavailable"));
	await h
		.db()
		.insertInto("credit_months")
		.values({
			user_id: USER,
			period: getCurrentPeriod(),
			allowance: 1000,
			consumed: 0,
			bonus: 0,
			updated_at: new Date().toISOString(),
		})
		.execute();
	await insertReadyAsset({
		assetId: ASSET,
		owner: USER,
		project_id: PROJECT,
		contentHash: "a".repeat(64),
		mimeType: "text/markdown",
		kind: "text",
		extension: ".md",
		sizeBytes: 14,
		gcsObjectKey: `projects/${PROJECT}/source.md`,
		originalFilename: reference.filename,
		extract,
	});
});
function request(
	messages: NovaUIMessage[],
	fields: Record<string, unknown> = {},
) {
	return new Request("http://localhost/api/chat", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			threadId: THREAD,
			expectedProjectId: PROJECT,
			messages,
			...fields,
		}),
	});
}
async function consumed() {
	return (
		await h
			.db()
			.selectFrom("credit_months")
			.select("consumed")
			.where("user_id", "=", USER)
			.executeTakeFirstOrThrow()
	).consumed;
}
async function prepareSource(status: typeof extract.status = "ready") {
	await h
		.db()
		.updateTable("media_assets")
		.set({ extract: JSON.stringify({ ...extract, status }) })
		.where("id", "=", ASSET)
		.execute();
}
async function withPeer(run: (peer: ChatResponsesPeer) => Promise<void>) {
	const peer = new ChatResponsesPeer();
	try {
		await withResponsesPeer(peer.handle, async (_provider, fetch) => {
			transport.current = fetch;
			try {
				await run(peer);
				peer.assertHealthy();
			} finally {
				transport.current = undefined;
				peer.close();
			}
		});
	} finally {
		peer.close();
	}
}
function finalText(peer: ChatResponsesPeer) {
	const response = peer.response();
	response.text("Please confirm which team collects the visits.");
	response.finish();
}

it.each(["build", "edit"] as const)(
	"rejects failed new sources before %s claims and accepts the same request after explicit preparation",
	async (mode) => {
		const fields =
			mode === "edit"
				? {
						appId: await h.seedApp({
							owner: USER,
							project_id: PROJECT,
							status: "complete",
						}),
					}
				: {};
		await withPeer(async (peer) => {
			const refused = await POST(request([message], fields));
			expect(refused.status).toBe(409);
			const rejection = sourceAdmissionRejectionSchema.parse(
				await refused.json(),
			);
			expect(rejection.references).toEqual([
				{ messageId: message.id, assetId: ASSET },
			]);
			expect(peer.requests).toHaveLength(0);
			expect(readTextObject).not.toHaveBeenCalled();
			expect(await consumed()).toBe(0);
			expect(
				await h.db().selectFrom("threads").select("thread_id").execute(),
			).toEqual([]);
			expect(
				await h.db().selectFrom("design_sessions").select("id").execute(),
			).toEqual([]);
			if (fields.appId !== undefined)
				expect((await h.readAppRow(fields.appId))?.lock_run_id).toBeNull();

			await prepareSource();
			finalText(peer);
			const accepted = await POST(request([message], fields));
			const wire = await accepted.text();
			expect(accepted.status).toBe(200);
			expect(wire).toContain("Please confirm");
			expect(peer.requests).toHaveLength(1);
			// The admitted content is reused by both executors, even if a second
			// storage read would fail. One read proves the source was not re-resolved.
			expect(readTextObject).toHaveBeenCalledTimes(1);
			expect(
				await h.db().selectFrom("threads").select("thread_id").execute(),
			).toEqual([{ thread_id: THREAD }]);
		});
	},
);

it.each(["editor", "viewer"] as const)(
	"rechecks %s access when another restart saves the app during file admission",
	async (role) => {
		await prepareSource();
		await withPeer(async (peer) => {
			finalText(peer);
			const first = await POST(
				request([{ ...message, id: "opening", metadata: undefined }]),
			);
			await first.text();
			expect(first.status).toBe(200);
		});
		const session = await h
			.db()
			.updateTable("design_sessions")
			.set({ run_lease_expires_at: new Date(0) })
			.where("owner_user_id", "=", USER)
			.returning(["id", "proposed_app_id", "run_id", "run_holder_nonce"])
			.executeTakeFirstOrThrow();
		const { id: designSessionId, proposed_app_id: appId } = session;
		if (!appId || !session.run_id || !session.run_holder_nonce)
			throw new Error("Expected a paused design");
		expect(
			await refundStaleDesignSessionRun(designSessionId, {
				mode: "build",
				runId: session.run_id,
				nonce: session.run_holder_nonce,
			}),
		).toBe("reaped");
		const target = { kind: "design-session" as const, designSessionId };
		const retired = await loadThread(target, THREAD, USER);
		if (retired?.expired_build_pause?.kind !== "message")
			throw new Error("Expected an expired message checkpoint");
		const history = retired.messages as NovaUIMessage[];
		const winner: NovaUIMessage = {
			id: "winning-tab",
			role: "user",
			parts: [{ type: "text", text: "The nurses collect visits." }],
		};
		// Commit the other tab's claim and first save between the route's
		// original authorization and its attempt to claim the same design.
		readTextObject.mockImplementationOnce(async () => {
			const runId = "winner";
			const { holderNonce } = await claimAndReserveDesignSessionRun(
				designSessionId,
				runId,
				USER,
				CREDITS_PER_BUILD,
				PROJECT,
			);
			const claim = { actorUserId: USER, runId, holderNonce };
			await upsertThreadTurn({
				...claim,
				target,
				expectedProjectId: PROJECT,
				threadId: THREAD,
				threadType: "build",
				streamId: "winning-stream",
				messages: [...history, winner],
				clearInputRound: true,
			});
			await materializeDesignFixture({
				...claim,
				designSessionId,
				appId,
				projectId: PROJECT,
			});
			await h.seedProjectMember(USER, PROJECT, role);
			return "Visit workflow";
		});
		const response = await POST(
			request([...history, message], {
				designSessionId,
				expiredBuildPauseId: retired.expired_build_pause.id,
			}),
		);
		const body = await response.json();
		if (role === "viewer") {
			expect(response.status).toBe(404);
			expect(body).toEqual({ error: "App not found", type: "not_found" });
		} else {
			expect(response.status).toBe(409);
			expect(body).toEqual({
				code: "input_round_stale",
				threadId: THREAD,
				inputRound: null,
				activeStreamId: "winning-stream",
			});
		}
		expect(await consumed()).toBe(CREDITS_PER_BUILD);
		expect(await loadThread(target, THREAD, USER)).toMatchObject({
			active_stream_id: "winning-stream",
			messages: [...history, winner],
		});
	},
);

async function deleteAfterAdmission() {
	await prepareSource();
	readTextObject.mockImplementationOnce(async () => {
		await h.db().deleteFrom("media_assets").where("id", "=", ASSET).execute();
		return "Visit workflow";
	});
}
async function readRejection(response: Response) {
	if (response.status === 409)
		return sourceAdmissionRejectionSchema.parse(await response.json());
	expect(response.status).toBe(200);
	const wire = await response.text();
	const chunks = wire
		.split("\n")
		.filter((line) => line.startsWith("data: {"))
		.map((line) => JSON.parse(line.slice(6)));
	const rejection = chunks.find(
		(chunk) => chunk.type === "data-source-rejection",
	);
	return sourceAdmissionRejectionSchema.parse(rejection?.data);
}

it.each(["build", "edit"] as const)(
	"offers explicit removal when a new %s source disappears after its bytes were admitted",
	async (mode) => {
		const fields =
			mode === "edit"
				? {
						appId: await h.seedApp({
							owner: USER,
							project_id: PROJECT,
							status: "complete",
						}),
					}
				: {};
		await deleteAfterAdmission();
		await withPeer(async (peer) => {
			const rejected = await POST(request([message], fields));
			const rejection = await readRejection(rejected);
			expect(rejection.references).toEqual([
				{ messageId: message.id, assetId: ASSET },
			]);
			expect(peer.requests).toHaveLength(0);
			expect(await consumed()).toBe(0);
			expect(
				await h.db().selectFrom("threads").select("thread_id").execute(),
			).toEqual([]);
			const session = await h
				.db()
				.selectFrom("design_sessions")
				.selectAll()
				.executeTakeFirst();
			if (fields.appId !== undefined)
				expect((await h.readAppRow(fields.appId))?.lock_run_id).toBeNull();
			finalText(peer);
			const accepted = await POST(
				request(
					retrySourceMessages([message], rejection, "remove"),
					session ? { designSessionId: session.id } : fields,
				),
			);
			expect(accepted.status).toBe(200);
			expect(await accepted.text()).toContain("Please confirm");
			expect(peer.requests).toHaveLength(1);
		});
	},
);

it("refuses stale readiness, missing extract bytes and an image download failure without a run or model request", async () => {
	const appId = await h.seedApp({
		owner: USER,
		project_id: PROJECT,
		status: "complete",
	});
	await withPeer(async (peer) => {
		for (const status of ["extracting", "ready"] as const) {
			await prepareSource(status);
			readTextObject.mockResolvedValueOnce(null);
			const response = await POST(request([message], { appId }));
			expect(response.status).toBe(409);
			await response.json();
		}
		await h
			.db()
			.updateTable("media_assets")
			.set({
				kind: "image",
				mime_type: "image/png",
				extension: ".png",
				media_format: "png",
				extract: null,
			})
			.where("id", "=", ASSET)
			.execute();
		const imageMessage: NovaUIMessage = {
			...message,
			metadata: {
				attachments: [{ ...reference, kind: "image", mimeType: "image/png" }],
			},
		};
		const response = await POST(request([imageMessage], { appId }));
		expect(response.status).toBe(409);
		await response.json();
		expect(peer.requests).toHaveLength(0);
		expect(await consumed()).toBe(0);
		expect(
			await h.db().selectFrom("threads").select("thread_id").execute(),
		).toEqual([]);
	});
});

it.each(["unreadable", "deleted-after-admission"])(
	"keeps a pending question round and its reservation intact for %s answer files; explicit removal resumes it",
	async (failure) => {
		await withPeer(async (peer) => {
			const question = peer.response();
			question.tool(
				"askQuestions",
				{
					header: "Workflow",
					questions: [
						{
							question: "Who collects visits?",
							options: [{ label: "Nurses" }],
						},
					],
				},
				{ callId: "team-question" },
			);
			question.finish();
			const opening: NovaUIMessage = { ...message, metadata: undefined };
			const first = await POST(request([opening]));
			await first.text();
			const session = await h
				.db()
				.selectFrom("design_sessions")
				.selectAll()
				.executeTakeFirstOrThrow();
			const target = {
				kind: "design-session" as const,
				designSessionId: session.id,
			};
			const paused = await loadThread(target, THREAD, USER);
			if (!paused?.input_round || !paused.holder_nonce)
				throw new Error("Expected an answer invitation");
			const answered = (paused.messages as NovaUIMessage[]).map((entry) => ({
				...entry,
				parts: entry.parts.map((part) =>
					part.type === "tool-askQuestions"
						? {
								type: "tool-askQuestions" as const,
								toolCallId: part.toolCallId,
								input: part.input,
								state: "output-available" as const,
								output: { "0": "Nurses" },
							}
						: part,
				),
			}));
			const reply: NovaUIMessage = {
				...message,
				id: "answer-files",
				parts: [{ type: "text", text: "Attached: workflow.md" }],
			};
			const messages = [...answered, reply];
			const fields = {
				designSessionId: session.id,
				runId: paused.run_id,
				holderNonce: paused.holder_nonce,
				inputRoundId: paused.input_round.id,
			};
			const beforeCredit = await consumed();
			if (failure === "deleted-after-admission") await deleteAfterAdmission();
			const response = await POST(request(messages, fields));
			const rejection = await readRejection(response);
			const stillPaused = await loadThread(target, THREAD, USER);
			expect(stillPaused?.input_round).toEqual(paused.input_round);
			expect(stillPaused?.holder_nonce).toBe(paused.holder_nonce);
			expect(stillPaused?.messages).toEqual(paused.messages);
			expect(await consumed()).toBe(beforeCredit);
			expect(peer.requests).toHaveLength(1);
			finalText(peer);
			const retry = await POST(
				request(retrySourceMessages(messages, rejection, "remove"), fields),
			);
			const wire = await retry.text();
			expect(retry.status).toBe(200);
			expect(wire).toContain("Please confirm");
			expect(peer.requests).toHaveLength(2);
			expect(
				incomingSourceReferences(
					(await loadThread(target, THREAD, USER))?.messages as NovaUIMessage[],
					paused.messages as NovaUIMessage[],
				),
			).toEqual([]);
		});
	},
);

it("reuses retained evidence after the Library source becomes unreadable during a later edit", async () => {
	const appId = await h.seedApp({
		owner: USER,
		project_id: PROJECT,
		status: "complete",
	});
	await prepareSource();
	await withPeer(async (peer) => {
		finalText(peer);
		const first = await POST(request([message], { appId }));
		await first.text();
		const target = { kind: "app" as const, appId };
		const saved = await loadThread(target, THREAD, USER);
		if (!saved) throw new Error("Expected an admitted conversation");
		await prepareSource("failed");
		readTextObject.mockResolvedValue(null);
		readTextObject.mockClear();
		const next: NovaUIMessage = {
			id: "unrelated-edit",
			role: "user",
			parts: [{ type: "text", text: "Rename the visit form" }],
		};
		finalText(peer);
		const second = await POST(
			request([...(saved.messages as NovaUIMessage[]), next], { appId }),
		);
		const wire = await second.text();
		expect(second.status).toBe(200);
		expect(wire).toContain("Please confirm");
		expect(peer.requests).toHaveLength(2);
		const history = JSON.stringify(peer.requests[1]);
		expect(history).toContain("Visit workflow");
		expect(readTextObject).not.toHaveBeenCalled();
		expect(history).toContain("Rename the visit form");
	});
});

it("checks every new message and refuses missing, foreign and mismatched references before reading bytes", async () => {
	const appId = await h.seedApp({
		owner: USER,
		project_id: PROJECT,
		status: "complete",
	});
	const last: NovaUIMessage = {
		id: "second-new-message",
		role: "user",
		parts: [{ type: "text", text: "Use the attached workflow" }],
	};
	await prepareSource();
	await withPeer(async (peer) => {
		// Moving the failed source earlier in a non-browser request cannot
		// turn it into historical evidence: neither message was admitted.
		await prepareSource("failed");
		const earlier = await POST(request([message, last], { appId }));
		expect(earlier.status).toBe(409);
		await earlier.json();
		await prepareSource();
		const missing = {
			...message,
			metadata: {
				attachments: [
					{ ...reference, assetId: testMediaAssetId("missing-source") },
				],
			},
		};
		const mismatch = {
			...message,
			metadata: { attachments: [{ ...reference, kind: "pdf" as const }] },
		};
		for (const input of [missing, mismatch]) {
			const response = await POST(request([input], { appId }));
			expect(response.status).toBe(409);
			await response.json();
		}
		await h.seedProjectMember("other-owner", "other-project", "owner");
		await h
			.db()
			.updateTable("media_assets")
			.set({ project_id: "other-project" })
			.where("id", "=", ASSET)
			.execute();
		const foreign = await POST(request([message], { appId }));
		expect(foreign.status).toBe(409);
		const body = await foreign.text();
		expect(body).not.toContain("other-project");
		expect(readTextObject).not.toHaveBeenCalled();
		expect(downloadAssetBytes).not.toHaveBeenCalled();
		expect(peer.requests).toHaveLength(0);
		expect(await consumed()).toBe(0);
	});
});

function startPreparation() {
	return prepareDocument(
		new NextRequest(`http://localhost/api/media/${ASSET}/extract`, {
			method: "POST",
		}),
		{ params: Promise.resolve({ assetId: ASSET }) },
	);
}

const sourceBytes = Buffer.from("Collect visit date and outcome");
const validExtraction = JSON.stringify({
	title: "Visit requirements",
	summary: "Collect visit data",
	extract: sourceBytes.toString(),
});
// The local Responses peer reports ten input and five output tokens.
const extractionCost = estimateCost(
	MODEL_ROLES.documentExtractor.modelId,
	10,
	5,
);

async function withPreparationPeer(
	run: (peer: ChatResponsesPeer) => Promise<void>,
) {
	const objects = new Map<string, string>();
	readTextObject.mockImplementation(
		async (key: string) => objects.get(key) ?? null,
	);
	writeTextObject.mockImplementation(async (key: string, text: string) => {
		objects.set(key, text);
	});
	downloadAssetBytes.mockResolvedValueOnce(sourceBytes);
	vi.stubEnv("OPENAI_API_KEY", "local-only");
	try {
		await withPeer(run);
	} finally {
		vi.unstubAllEnvs();
	}
}

it("explicit preparation rebuilds a missing ready extract before the same rejected message can run", async () => {
	await prepareSource();
	await withPreparationPeer(async (peer) => {
		const rejected = await POST(request([message]));
		expect(rejected.status).toBe(409);
		await rejected.json();
		expect(peer.requests).toHaveLength(0);
		expect(await consumed()).toBe(0);
		const extraction = peer.response();
		extraction.text(validExtraction);
		extraction.finish();
		const prepared = await startPreparation();
		expect(await prepared.text()).toContain('"status":"ready"');
		expect(prepared.status).toBe(200);
		const cached = await startPreparation();
		expect(await cached.text()).toContain('"status":"ready"');
		expect(writeTextObject).toHaveBeenCalledOnce();
		expect(peer.requests).toHaveLength(1);
		expect(await getMonthlyUsage(USER)).toMatchObject({
			input_tokens: 10,
			output_tokens: 5,
			request_count: 1,
			cost_estimate: extractionCost,
		});
		expect(await consumed()).toBe(0);
		finalText(peer);
		const accepted = await POST(request([message]));
		expect(accepted.status).toBe(200);
		expect(await accepted.text()).toContain("Please confirm");
		expect(peer.requests).toHaveLength(2);
		expect(await getMonthlyUsage(USER)).toMatchObject({
			input_tokens: 20,
			output_tokens: 10,
			request_count: 2,
		});
	});
});

it("counts each billed retry against the requesting editor's cap even if no extract is published", async () => {
	const editor = "preparing-editor";
	await h.seedProjectMember(editor, PROJECT, "editor");
	requireSession.mockResolvedValue({ user: { id: editor } });
	const period = getCurrentPeriod();
	const previous = COST_BACKSTOP_USD - 2.5 * extractionCost;
	await h
		.db()
		.insertInto("usage_months")
		.values({
			user_id: editor,
			period,
			request_count: 1,
			input_tokens: 100,
			output_tokens: 50,
			cost_estimate: previous,
			updated_at: new Date(),
		})
		.execute();
	await withPreparationPeer(async (peer) => {
		downloadAssetBytes
			.mockResolvedValueOnce(sourceBytes)
			.mockResolvedValueOnce(sourceBytes);
		// The provider can report usage even when the stream throws, its
		// completed output is unusable, or the storage write fails later.
		const failed = peer.response();
		failed.text('{"title":"Partial"');
		failed.fail("Could not finish");
		const malformed = peer.response();
		malformed.text('{"title":"Only the title"}');
		malformed.finish();
		const complete = peer.response();
		complete.text(validExtraction);
		complete.finish();
		writeTextObject.mockRejectedValueOnce(new Error("Storage unavailable"));
		for (let attempt = 1; attempt <= 3; attempt++) {
			const response = await startPreparation();
			expect(await response.text()).toContain('"status":"failed"');
			const usage = await getMonthlyUsage(editor, period);
			expect(usage).toMatchObject({
				input_tokens: 100 + 10 * attempt,
				output_tokens: 50 + 5 * attempt,
				request_count: 1 + attempt,
			});
			expect(usage?.cost_estimate).toBeCloseTo(
				previous + extractionCost * attempt,
				10,
			);
		}
		const refused = await startPreparation();
		await refused.text();
		expect(refused.status).toBe(429);
		expect(peer.requests).toHaveLength(3);
		expect(writeTextObject).toHaveBeenCalledOnce();
		expect(await getMonthlyUsage(USER)).toBeNull();
		expect(await h.readConsumed(editor, period)).toBeUndefined();
		expect(await consumed()).toBe(0);
	});
});

it("reuses a result published after a concurrent cache miss and bills only the winner's admission month", async () => {
	const editor = "late-editor";
	await h.seedProjectMember(editor, PROJECT, "editor");
	await withPreparationPeer(async (peer) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date(2026, 5, 30, 23, 59, 59));
			const admission = getCurrentPeriod();
			const missed = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<null>();
			readTextObject.mockImplementationOnce(() => {
				missed.resolve();
				return resume.promise;
			});
			const late = (await startPreparation()).text();
			try {
				await Promise.race([
					missed.promise,
					late.then(() => {
						throw new Error("Preparation ended before reading the cache");
					}),
				]);
				requireSession.mockResolvedValueOnce({ user: { id: editor } });
				const extraction = peer.response();
				extraction.text(validExtraction);
				const winning = await startPreparation();
				vi.setSystemTime(new Date(2026, 6, 1, 0, 0, 1));
				extraction.finish();
				expect(await winning.text()).toContain('"status":"ready"');
			} finally {
				resume.resolve(null);
				await late;
			}
			expect(await late).toContain('"status":"ready"');
			expect(peer.requests).toHaveLength(1);
			expect(downloadAssetBytes).toHaveBeenCalledOnce();
			expect(await getMonthlyUsage(editor, admission)).toMatchObject({
				request_count: 1,
				cost_estimate: extractionCost,
			});
			expect(await getMonthlyUsage(editor)).toBeNull();
			expect(await getMonthlyUsage(USER, admission)).toBeNull();
			expect(await getMonthlyUsage(USER)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});

it.each([
	{ omitUsage: true },
	{ outputTokens: -3 },
	{ outputTokens: 0.5 },
	{ outputTokens: 0 },
	{ totalTokens: 40 },
])(
	"keeps an extract unpublished without a valid receipt (%o)",
	async (receipt) => {
		await withPreparationPeer(async (peer) => {
			const extraction = peer.response();
			extraction.text(validExtraction);
			extraction.finish(receipt);
			const response = await startPreparation();
			expect(await response.text()).toContain('"status":"failed"');
			expect(peer.requests).toHaveLength(1);
			expect(writeTextObject).not.toHaveBeenCalled();
			// A reported input-only request is still billable, but no generated
			// output can be accepted with a zero output count.
			const recorded = await getMonthlyUsage(USER);
			if ("outputTokens" in receipt && receipt.outputTokens === 0) {
				expect(recorded).toMatchObject({
					input_tokens: 10,
					output_tokens: 0,
					request_count: 1,
				});
			} else {
				expect(recorded).toBeNull();
			}
		});
	},
);

it("keeps a successful response unpublished if its usage write fails", async () => {
	await h
		.pool()
		.query(
			"ALTER TABLE usage_months ADD CONSTRAINT refused_write CHECK (false)",
		);
	await withPreparationPeer(async (peer) => {
		const extraction = peer.response();
		extraction.text(validExtraction);
		extraction.finish();
		const response = await startPreparation();
		expect(await response.text()).toContain('"status":"failed"');
		expect(peer.requests).toHaveLength(1);
		expect(writeTextObject).not.toHaveBeenCalled();
		expect(await getMonthlyUsage(USER)).toBeNull();
	});
});
