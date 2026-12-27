import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import type { NovaUIMessage } from "@/lib/chat/attachmentRefs";
import { createInputRoundContinuation } from "@/lib/chat/inputRoundContinuation";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { canonicalAppGenesis } from "@/lib/doc/scaffolds";
import { asMediaAssetId } from "@/lib/domain/multimedia";
import { createDesignProgressStore } from "@/lib/session/designProgressStore";
import {
	adoptTranscriptKeepingRicherLocal,
	applyThreadActivationProgress,
	authoritativeThreadActivationOptions,
	buildContinuationAction,
	chatCallbackCanPublish,
	chatGenerationCanWrite,
	chatRequestIsRedrive,
	claimDesignAgentPath,
	designBuildCanResume,
	designProgressLocksInitialBuild,
	designProgressOwnsActivityStatus,
	designProgressTracksBuildFailure,
	designSessionScopeTracksProgress,
	expectedProjectIdForChatRequest,
	initialThreadDesignSessionId,
	mergeRetainedUserTextSuffix,
	parseAppMaterializationReceipt,
	rememberDesignBuildResumeEligibility,
	retireProjectAttachmentRefs,
	threadActivationNeedsIncompleteSeed,
	threadActivationProgress,
	threadResumeHealPath,
	threadResumeHealTarget,
	trailingDesignWaitsForInput,
	trailingTypedDesignWaitContinuation,
} from "./chatLifecycle";

describe("design wait terminal", () => {
	it("recognizes only a successful wait in the trailing assistant step", () => {
		expect(
			trailingDesignWaitsForInput([
				{
					role: "assistant",
					parts: [
						{ type: "step-start" },
						{
							type: "tool-waitForInput",
							state: "output-available",
							output: { ok: true, awaitingInput: true },
						},
					],
				},
			]),
		).toBe(true);
		expect(
			trailingDesignWaitsForInput([
				{
					role: "assistant",
					parts: [
						{ type: "step-start" },
						{
							type: "tool-waitForInput",
							state: "input-available",
						},
					],
				},
			]),
		).toBe(false);
	});

	it("retries only the exact retained reply to a current input round", () => {
		const messages = [
			{
				id: "pause",
				role: "assistant",
				parts: [{ type: "text", text: "Which clinic?" }],
			},
			{ id: "reply", role: "user", parts: [{ type: "text", text: "North" }] },
		];
		const round = {
			id: "round",
			kind: "message" as const,
			assistantMessageId: "pause",
			toolCallIds: [],
			state: "pending" as const,
			acceptedStreamId: null,
		};
		expect(trailingTypedDesignWaitContinuation(messages, round)).toBe(true);
		expect(
			trailingTypedDesignWaitContinuation(messages, {
				...round,
				state: "consumed",
			}),
		).toBe(false);
		expect(
			trailingTypedDesignWaitContinuation(messages, {
				...round,
				assistantMessageId: "other",
			}),
		).toBe(false);
	});

	it("keeps an exact wait continuation retryable after the optimistic user message", () => {
		const wait = {
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{
					type: "tool-waitForInput",
					state: "output-available",
					output: { ok: true, awaitingInput: true },
				},
			],
		};
		expect(
			trailingTypedDesignWaitContinuation([
				wait,
				{ role: "user", parts: [{ type: "text", text: "The rest" }] },
			]),
		).toBe(true);
		expect(
			trailingTypedDesignWaitContinuation([
				wait,
				{ role: "user", parts: [{ type: "text", text: "The rest" }] },
				{ role: "assistant", parts: [{ type: "text", text: "Received" }] },
			]),
		).toBe(false);
	});

	it("reclaims the agent path before retry and refuses a concurrent blank app", () => {
		const agentEngaged = { current: false };
		let sendFailed = true;
		expect(
			claimDesignAgentPath({
				blankAppCreationInProgress: false,
				agentEngaged,
				clearSendFailure: () => {
					sendFailed = false;
				},
			}),
		).toBe(true);
		expect(agentEngaged.current).toBe(true);
		expect(sendFailed).toBe(false);

		agentEngaged.current = false;
		sendFailed = true;
		expect(
			claimDesignAgentPath({
				blankAppCreationInProgress: true,
				agentEngaged,
				clearSendFailure: () => {
					sendFailed = false;
				},
			}),
		).toBe(false);
		expect(agentEngaged.current).toBe(false);
		expect(sendFailed).toBe(true);
	});
});

describe("interrupted-turn request routing", () => {
	it("preserves automatic regenerate redrive semantics", () => {
		const continuation = createInputRoundContinuation({});
		expect(
			chatRequestIsRedrive("regenerate-message", undefined, continuation),
		).toBe(true);
		expect(
			chatRequestIsRedrive("submit-message", { redrive: true }, continuation),
		).toBe(true);
		expect(
			chatRequestIsRedrive("submit-message", undefined, continuation),
		).toBe(false);
	});

	it("offers only a stopped recoverable build an resume", () => {
		expect(
			designBuildCanResume(
				{
					failure: { message: "Temporary failure", recoverable: true },
					stage: null,
				},
				true,
				"ready",
			),
		).toBe(true);
		expect(
			designBuildCanResume(
				{
					failure: { message: "Build defect", recoverable: false },
					stage: null,
				},
				true,
				"ready",
			),
		).toBe(false);
		expect(
			designBuildCanResume(
				{
					failure: { message: "Temporary failure", recoverable: true },
					stage: null,
				},
				true,
				"streaming",
			),
		).toBe(false);
		expect(
			designBuildCanResume(
				{ failure: null, stage: "incomplete" },
				true,
				"ready",
			),
		).toBe(true);
	});

	it("retains recoverable resume eligibility across a thread reset and revokes it on terminal evidence", () => {
		const resumable = new Set<string>();
		rememberDesignBuildResumeEligibility(resumable, {
			designSessionId: "design-1",
			failure: { message: "Infrastructure stopped", recoverable: true },
			stage: null,
		});
		expect([...resumable]).toEqual(["design-1"]);
		expect(
			threadActivationNeedsIncompleteSeed({
				designSessionId: "design-1",
				buildUnfinished: true,
				resume: false,
				redrive: false,
				resumableDesignSessionIds: resumable,
			}),
		).toBe(true);
		expect(
			threadActivationNeedsIncompleteSeed({
				designSessionId: "design-1",
				buildUnfinished: true,
				resume: true,
				redrive: false,
				resumableDesignSessionIds: resumable,
			}),
		).toBe(false);

		rememberDesignBuildResumeEligibility(resumable, {
			designSessionId: "design-1",
			failure: null,
			stage: "ready",
		});
		expect(resumable.size).toBe(0);
	});
});

describe("design progress activity ownership", () => {
	it("treats completed design lineage as edit routing, not active progress", () => {
		expect(
			designSessionScopeTracksProgress(
				{ designSessionId: "design", materializedAppId: "app" },
				false,
			),
		).toBe(false);
		expect(
			designSessionScopeTracksProgress(
				{ designSessionId: "design", materializedAppId: "app" },
				true,
			),
		).toBe(true);
		expect(
			designSessionScopeTracksProgress(
				{ designSessionId: "design", materializedAppId: null },
				false,
			),
		).toBe(true);
	});

	it("keeps the design status through post-materialization build work", () => {
		expect(
			designProgressOwnsActivityStatus(
				{ active: true, stage: "building" },
				"streaming",
			),
		).toBe(true);
		expect(
			designProgressOwnsActivityStatus(
				{ active: true, stage: "reviewing-app" },
				"streaming",
			),
		).toBe(true);
	});

	it("shows completion until stream close, then returns to a quiet composer", () => {
		expect(
			designProgressOwnsActivityStatus(
				{ active: true, stage: "ready" },
				"streaming",
			),
		).toBe(true);
		expect(
			designProgressOwnsActivityStatus(
				{ active: true, stage: "ready" },
				"ready",
			),
		).toBe(false);
	});

	it("releases stale working status on a transport error", () => {
		expect(
			designProgressOwnsActivityStatus(
				{ active: true, stage: "building" },
				"error",
			),
		).toBe(false);
		expect(
			designProgressOwnsActivityStatus(
				{ active: true, stage: "failed" },
				"error",
			),
		).toBe(true);
	});

	it("tracks failures across unfinished materialized build phases, not edits", () => {
		const preApp = {
			designSessionId: "design",
			materializedAppId: null,
			activeSlice: null,
		};
		const materialized = { ...preApp, materializedAppId: "app" };
		expect(designProgressTracksBuildFailure(preApp, false)).toBe(true);
		expect(designProgressTracksBuildFailure(materialized, true)).toBe(true);
		expect(designProgressTracksBuildFailure(materialized, false)).toBe(false);
	});

	it("locks only an actually unfinished initial build", () => {
		const historicalDesignThread = {
			active: true,
			stage: "planning",
		} as const;
		expect(designProgressLocksInitialBuild(historicalDesignThread, true)).toBe(
			true,
		);
		expect(designProgressLocksInitialBuild(historicalDesignThread, false)).toBe(
			false,
		);
		expect(
			designProgressLocksInitialBuild(
				{ active: false, stage: "planning" },
				true,
			),
		).toBe(true);
		expect(
			designProgressLocksInitialBuild({ active: true, stage: "ready" }, true),
		).toBe(true);
	});
});

describe("authoritative thread activation", () => {
	it("uses the page design on refresh only if the page has no conversation", () => {
		expect(initialThreadDesignSessionId(null, "page")).toBe("page");
		expect(
			initialThreadDesignSessionId({ design_session_id: null }, "page"),
		).toBeUndefined();
		expect(
			initialThreadDesignSessionId({ design_session_id: "saved" }, "page"),
		).toBe("saved");
	});
	it("keeps a sealed request with a live lease idle until a fresh load", () => {
		const activation = authoritativeThreadActivationOptions(
			{
				run_id: "run-failed",
				active_stream_id: null,
				recovery_pending: true,
				messages: [],
			},
			true,
		);
		expect(activation).toMatchObject({ resume: false, redrive: false });
		const continuation = createInputRoundContinuation(activation);
		expect(continuation.recoveryPending).toBe(true);
		expect(continuation.requiresReconciliation).toBe(true);
		expect(continuation.canContinueReview).toBe(false);
		expect(continuation.actionableRound).toBeNull();
	});
	it("passes through the actor-bound holder nonce and clears it when omitted", () => {
		expect(
			authoritativeThreadActivationOptions(
				{
					run_id: "run-paused",
					holder_nonce: "00000000-0000-4000-8000-000000000001",
					active_stream_id: "stream-live",
					messages: [],
				},
				true,
			),
		).toEqual({
			runId: "run-paused",
			activeStreamId: "stream-live",
			holderNonce: "00000000-0000-4000-8000-000000000001",
			inputRound: null,
			legacyInputPause: false,
			expiredBuildPause: undefined,
			resume: true,
			redrive: false,
			buildResume: true,
			buildUnfinished: true,
			designSessionId: null,
		});
		expect(
			authoritativeThreadActivationOptions(
				{
					run_id: "run-terminal",
					active_stream_id: null,
					messages: [],
				},
				false,
			),
		).toMatchObject({ holderNonce: undefined, resume: false, redrive: false });
		expect(
			authoritativeThreadActivationOptions(
				{
					run_id: "run-already-redriven",
					active_stream_id: null,
					resume_interrupted: true,
					messages: [],
				},
				true,
				{ allowRedrive: false },
			),
		).toMatchObject({ redrive: false, buildResume: false });
	});

	it("re-drives an interrupted turn whose transcript ends on a PARTIAL assistant message", () => {
		/* Barrier persistence: a dead run leaves closed-state parts behind, so
		 * the trigger is the server's interruption stamp, never trailing role. */
		expect(
			authoritativeThreadActivationOptions(
				{
					run_id: "run-dead",
					active_stream_id: null,
					resume_interrupted: true,
					messages: [
						{
							id: "m1",
							role: "user" as const,
							parts: [{ type: "text", text: "go" }],
						},
						{
							id: "m2",
							role: "assistant" as const,
							parts: [{ type: "text", text: "half an answer" }],
						},
					],
				},
				true,
			),
		).toMatchObject({ redrive: true, buildResume: true });
	});

	it("never re-drives an ANSWERED trailing ask round (the answers live in that message)", () => {
		expect(
			authoritativeThreadActivationOptions(
				{
					run_id: "run-dead",
					active_stream_id: null,
					resume_interrupted: true,
					messages: [
						{
							id: "m1",
							role: "user" as const,
							parts: [{ type: "text", text: "go" }],
						},
						{
							id: "m2",
							role: "assistant" as const,
							parts: [
								{ type: "step-start" },
								{
									type: "tool-askQuestions",
									state: "output-available",
									toolCallId: "c1",
								},
							],
						},
					],
				},
				true,
			),
		).toMatchObject({ redrive: false });
	});

	it("never re-drives an answered round buried under a later completed step (a died continuation)", () => {
		/* The continuation appended a completed step to the SAME message after
		 * the answered round, then died. The ask parts are no longer in the
		 * message's LAST step, but the user's answers still live in the
		 * message a re-drive would trim, so the WHOLE message is scanned. */
		expect(
			authoritativeThreadActivationOptions(
				{
					run_id: "run-dead",
					active_stream_id: null,
					resume_interrupted: true,
					messages: [
						{
							id: "m1",
							role: "user" as const,
							parts: [{ type: "text", text: "go" }],
						},
						{
							id: "m2",
							role: "assistant" as const,
							parts: [
								{ type: "step-start" },
								{
									type: "tool-askQuestions",
									state: "output-available",
									toolCallId: "c1",
								},
								{ type: "step-start" },
								{ type: "text", text: "a completed post-answer step" },
							],
						},
					],
				},
				true,
			),
		).toMatchObject({ redrive: false });
	});

	it("blocks an unanswered ask round only while the run is GENUINELY paused", () => {
		const askRound = {
			run_id: "run-ask",
			active_stream_id: null,
			resume_interrupted: true,
			messages: [
				{
					id: "m1",
					role: "user" as const,
					parts: [{ type: "text", text: "go" }],
				},
				{
					id: "m2",
					role: "assistant" as const,
					parts: [
						{ type: "step-start" },
						{
							type: "tool-askQuestions",
							state: "input-available",
							toolCallId: "c1",
						},
					],
				},
			],
		};
		/* Genuinely paused: the answer POST is the recovery path. */
		expect(
			authoritativeThreadActivationOptions(
				{ ...askRound, run_paused: true },
				true,
			),
		).toMatchObject({ redrive: false });
		/* Died before it could pause: the card shows but nothing can answer
		 * it, so re-driving (and re-asking) is correct recovery. */
		expect(authoritativeThreadActivationOptions(askRound, true)).toMatchObject({
			redrive: true,
		});
	});
});

describe("new-app Project handoff", () => {
	it("keeps the Project seeded by /build/new instead of a later active-Project cookie", () => {
		const buildNewSession = {
			appId: undefined,
			projectId: "project-seeded-before-cross-tab-switch",
		};

		expect(expectedProjectIdForChatRequest(buildNewSession)).toBe(
			"project-seeded-before-cross-tab-switch",
		);
		expect(
			expectedProjectIdForChatRequest({
				appId: "existing-app",
				projectId: "project-does-not-ride-existing-app-requests",
			}),
		).toBeUndefined();
	});

	it("accepts only a complete authoritative activation receipt", () => {
		const empty = hydratePersistedBlueprint({
			appId: "app-1",
			appName: "",
			connectRoles: [],
			appSettings: { showSavedForms: false, showIncompleteForms: false },
			caseTypes: null,
			modules: {},
			forms: {},
			fields: {},
			moduleOrder: [],
			formOrder: {},
			fieldOrder: {},
		});
		const genesis = canonicalAppGenesis(empty);
		const verdict = mutationCommitVerdict(
			empty,
			genesis.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(true);
		const receipt = {
			eventVersion: 1,
			designSessionId: null,
			appId: "app-1",
			projectId: "project-1",
			role: "editor",
			canEdit: true,
			seq: 1,
			batchId: "genesis:app-1",
			changeSetId: null,
			snapshotDigest: "ab".repeat(32),
			blueprint: toPersistableDoc(verdict.nextDoc),
			starter: {
				moduleUuid: genesis.moduleUuid,
				formUuid: genesis.formUuid,
				fieldUuid: genesis.fieldUuid,
			},
		};

		expect(parseAppMaterializationReceipt(receipt)).toEqual({
			...receipt,
			adoption: null,
		});
		expect(
			parseAppMaterializationReceipt({ ...receipt, role: undefined }),
		).toBeNull();
		expect(parseAppMaterializationReceipt({ ...receipt, seq: 0 })).toBeNull();
		expect(
			parseAppMaterializationReceipt({
				...receipt,
				starter: { ...receipt.starter, fieldUuid: genesis.formUuid },
			}),
		).toBeNull();
		expect(
			parseAppMaterializationReceipt({ ...receipt, unexpected: true }),
		).toBeNull();
		/* A design-slice receipt has no starter and an arbitrary meaningful
		 * blueprint; only identity + digest shape are asserted structurally. */
		expect(
			parseAppMaterializationReceipt({
				...receipt,
				designSessionId: "0b944e00-722d-48ab-8d4d-47e922970b5f",
				changeSetId: "cs-1",
				starter: null,
			}),
		).toMatchObject({ starter: null });
		/* A design-slice receipt read back after a fold horizon carries the
		 * saved app's later sequence; the blank starter is only ever born. */
		expect(
			parseAppMaterializationReceipt({
				...receipt,
				designSessionId: "0b944e00-722d-48ab-8d4d-47e922970b5f",
				changeSetId: "cs-1",
				starter: null,
				seq: 4,
			}),
		).toMatchObject({ seq: 4, starter: null });
		expect(parseAppMaterializationReceipt({ ...receipt, seq: 4 })).toBeNull();
		expect(parseAppMaterializationReceipt({ ...receipt, seq: 1.5 })).toBeNull();
		expect(
			parseAppMaterializationReceipt({
				...receipt,
				snapshotDigest: "not-a-digest",
			}),
		).toBeNull();
	});
});

describe("post-resume transcript healing", () => {
	it("keeps the reviewed plan on pause refresh only within this Project, thread and design", () => {
		const store = createDesignProgressStore();
		const scope = { designSessionId: "design", materializedAppId: "app" };
		const plan = { revision: 2, reviewedRevision: 2, markdown: "Clinic plan" };
		const progress = { scope, stage: "review-paused" as const };
		const seed = () =>
			store
				.getState()
				.seedSession({ ...scope, stage: "building", revision: 7, plan });
		seed();
		applyThreadActivationProgress(store.getState(), progress, true);
		expect(store.getState()).toMatchObject({
			stage: "review-paused",
			plan,
			revision: 7,
		});
		applyThreadActivationProgress(
			store.getState(),
			{ scope, stage: null },
			true,
		);
		expect(store.getState().plan).toEqual(plan);
		for (const [sameThreadAndProject, nextScope] of [
			[false, scope],
			[true, { ...scope, designSessionId: "another" }],
			[true, { ...scope, materializedAppId: "another" }],
		] as const) {
			seed();
			applyThreadActivationProgress(
				store.getState(),
				{ ...progress, scope: nextScope },
				sameThreadAndProject,
			);
			expect(store.getState()).toMatchObject({
				...nextScope,
				plan: null,
				revision: 0,
			});
		}
		seed();
		applyThreadActivationProgress(store.getState(), null, true);
		expect(store.getState().plan).toBeNull();
	});

	it("restores an app-owned build without changing its send target or confusing a reaped pause for a pending review", () => {
		const known = { designSessionId: "bound", materializedAppId: "app" };
		const thread = {
			run_id: "run",
			design_session_id: null,
			active_stream_id: null,
			messages: [],
		};
		const idle = authoritativeThreadActivationOptions(thread, true);
		const input = {
			...idle,
			known,
			materializedAppId: "app",
			resumableDesignSessionIds: new Set(["bound"]),
		};
		expect(idle.designSessionId).toBeNull();
		expect(threadActivationProgress(input)).toEqual({
			scope: known,
			stage: "incomplete",
		});
		expect(threadActivationProgress({ ...input, known: undefined })).toBeNull();
		expect(
			threadActivationProgress({ ...input, materializedAppId: "other" }),
		).toBeNull();
		expect(
			threadActivationProgress({ ...input, buildUnfinished: false }),
		).toBeNull();
		expect(threadActivationProgress({ ...input, resume: true })).toEqual({
			scope: known,
			stage: null,
		});
		const pending = authoritativeThreadActivationOptions(
			{
				...thread,
				run_paused: true,
				input_round: {
					id: "review",
					kind: "review",
					state: "pending",
					assistantMessageId: "message",
					toolCallIds: [],
					acceptedStreamId: null,
				},
			},
			true,
		);
		expect(threadActivationProgress({ ...input, ...pending })).toEqual({
			scope: known,
			stage: "review-paused",
		});
		const session = { appId: "app", buildUnfinished: true };
		const paused = { stage: "review-paused" as const, failure: null };
		expect(
			buildContinuationAction(
				paused,
				session,
				"ready",
				createInputRoundContinuation(pending),
			),
		).toBeNull();
		const owned = createInputRoundContinuation({
			...pending,
			holderNonce: "private",
		});
		const deliberate = buildContinuationAction(paused, session, "ready", owned);
		expect(deliberate).toEqual({
			kind: "review",
			message: { text: "Please continue the unfinished peer review." },
			options: undefined,
		});
		expect(owned.requestIdentity.inputRoundId).toBe("review");
		const afterTimeout = authoritativeThreadActivationOptions(
			{
				...thread,
				expired_build_pause: { kind: "review", id: "checkpoint-review" },
			},
			true,
		);
		expect(threadActivationProgress({ ...input, ...afterTimeout })?.stage).toBe(
			"review-paused",
		);
		const fresh = createInputRoundContinuation(afterTimeout);
		expect(buildContinuationAction(paused, session, "ready", fresh)).toEqual(
			deliberate,
		);
		expect(JSON.parse(JSON.stringify(fresh.requestIdentity))).toEqual({
			expiredBuildPauseId: "checkpoint-review",
		});
		for (const tab of [fresh, owned]) {
			expect(
				buildContinuationAction(
					paused,
					{ ...session, buildUnfinished: false },
					"ready",
					tab,
				),
			).toBeNull();
		}
		expect(
			buildContinuationAction(paused, session, "streaming", fresh),
		).toBeNull();
		fresh.beginRun("new-review");
		expect(buildContinuationAction(paused, session, "ready", fresh)).toBeNull();
		const expired = authoritativeThreadActivationOptions(
			{
				...thread,
				expired_build_pause: { kind: "questions", id: "checkpoint-questions" },
			},
			true,
		);
		expect(expired.redrive).toBe(false);
		expect(
			threadActivationProgress({
				...input,
				...expired,
				resumableDesignSessionIds: new Set(),
			}),
		).toEqual({ scope: known, stage: "incomplete" });
		const incomplete = { stage: "incomplete" as const, failure: null };
		// A /build/new tab promotes in place without a new page seed. Its
		// live app ID decides whether Resume is offered for a saved workflow.
		expect(
			buildContinuationAction(
				incomplete,
				session,
				"ready",
				createInputRoundContinuation(idle),
			),
		).toMatchObject({ kind: "build", options: { body: { redrive: true } } });
		const preApp = { buildUnfinished: true };
		expect(
			buildContinuationAction(
				incomplete,
				preApp,
				"ready",
				createInputRoundContinuation(idle),
			),
		).toBeNull();
		for (const live of [session, preApp]) {
			expect(
				buildContinuationAction(
					incomplete,
					live,
					"ready",
					createInputRoundContinuation(expired),
				),
			).toEqual({
				kind: "questions",
				message: undefined,
				options: { body: { redrive: true } },
			});
		}
		const exhausted = createInputRoundContinuation({
			...expired,
			expiredBuildPause: { kind: "message", id: "checkpoint-message" },
		});
		expect(
			buildContinuationAction(incomplete, session, "ready", exhausted),
		).toEqual({
			kind: "build",
			message: { text: "Please continue building the app." },
			options: undefined,
		});
		expect(JSON.parse(JSON.stringify(exhausted.requestIdentity))).toEqual({
			expiredBuildPauseId: "checkpoint-message",
		});
	});
	it("uses the design-session authority before an app exists", () => {
		const target = threadResumeHealTarget(undefined, "design-1");
		expect(target).toEqual({ kind: "design-session", id: "design-1" });
		if (target === null) throw new Error("Expected a design-session target.");
		expect(threadResumeHealPath(target, "thread/1")).toBe(
			"/api/design-sessions/design-1/threads/thread%2F1",
		);
	});

	it("switches to the app authority after materialization", () => {
		const target = threadResumeHealTarget("app-1", "design-1");
		expect(target).toEqual({ kind: "app", id: "app-1" });
		if (target === null) throw new Error("Expected an app target.");
		expect(threadResumeHealPath(target, "thread-1")).toBe(
			"/api/apps/app-1/threads/thread-1",
		);
	});
});

describe("adoptTranscriptKeepingRicherLocal", () => {
	it("keeps an earlier completed reply but never restores an older answer from a longer copy", () => {
		const answer = {
			type: "tool-askQuestions" as const,
			toolCallId: "team",
			input: { question: "Who?" },
			state: "output-available" as const,
			output: { "0": "Nurses" },
		};
		const earlier: NovaUIMessage = {
			id: "earlier",
			role: "assistant",
			parts: [answer],
		};
		const current: NovaUIMessage = {
			id: "current",
			role: "assistant",
			parts: [answer],
		};
		const suffix = { type: "text" as const, text: "I'll follow up." };
		const complete = {
			...earlier,
			parts: [
				{
					output: answer.output,
					input: answer.input,
					toolCallId: answer.toolCallId,
					state: answer.state,
					type: answer.type,
				},
				suffix,
			],
		};
		for (const stale of [
			{ ...answer, output: { "0": "Coaches" } },
			{ ...answer, state: "input-available" as const, output: undefined },
		]) {
			expect(
				adoptTranscriptKeepingRicherLocal(
					[earlier, current],
					[complete, { ...current, parts: [stale, suffix] }],
				),
			).toEqual([complete, current]);
		}
	});

	it("keeps a delivered text suffix within the same streamed part when the stored barrier lags", () => {
		const stored = [
			{
				id: "answer",
				role: "assistant",
				parts: [{ type: "text", text: "Your app" }],
			},
		] satisfies NovaUIMessage[];
		const local = [
			{
				id: "answer",
				role: "assistant",
				parts: [{ type: "text", text: "Your app is ready to preview." }],
			},
		] satisfies NovaUIMessage[];
		expect(adoptTranscriptKeepingRicherLocal(stored, local)[0]?.parts).toEqual(
			local[0].parts,
		);
	});

	it("retains completed reasoning text while honoring changed non-text parts", () => {
		const stored = [
			{
				id: "answer",
				role: "assistant",
				parts: [
					{ type: "reasoning", text: "Check", state: "streaming" },
					{ type: "text", text: "Stored answer" },
				],
			},
		] satisfies NovaUIMessage[];
		const local = [
			{
				id: "answer",
				role: "assistant",
				parts: [
					{ type: "reasoning", text: "Check the workflow", state: "done" },
					{ type: "text", text: "Stored answer" },
				],
			},
		] satisfies NovaUIMessage[];
		expect(adoptTranscriptKeepingRicherLocal(stored, local)[0]).toBe(local[0]);
		const authoritative = [
			{
				...stored[0],
				parts: [
					{ type: "reasoning", text: "Check", state: "streaming" },
					{ type: "text", text: "A corrected answer" },
				],
			},
		] satisfies NovaUIMessage[];
		expect(adoptTranscriptKeepingRicherLocal(authoritative, local)[0]).toBe(
			authoritative[0],
		);
	});

	it("keeps authoritative rewritten text even when the local copy is longer", () => {
		const stored = [
			{
				id: "answer",
				role: "assistant",
				parts: [{ type: "text", text: "The corrected answer." }],
			},
		] satisfies NovaUIMessage[];
		const local = [
			{
				id: "answer",
				role: "assistant",
				parts: [
					{
						type: "text",
						text: "An older answer with different and much longer text.",
					},
				],
			},
		] satisfies NovaUIMessage[];
		expect(adoptTranscriptKeepingRicherLocal(stored, local)[0]?.parts).toEqual(
			stored[0].parts,
		);
	});

	it("keeps the richer LOCAL assistant copy, drops local-only messages, and leaves user messages stored", () => {
		const stored = [
			{
				id: "u1",
				role: "user" as const,
				parts: [{ type: "text" as const, text: "go" }],
			},
			{
				id: "a1",
				role: "assistant" as const,
				parts: [{ type: "text" as const, text: "partial" }],
			},
		] satisfies NovaUIMessage[];
		const local = [
			{
				id: "u1",
				role: "user" as const,
				parts: [
					{ type: "text" as const, text: "go" },
					{ type: "text" as const, text: "phantom extra" },
				],
			},
			{
				id: "a1",
				role: "assistant" as const,
				parts: [
					{ type: "text" as const, text: "partial" },
					{ type: "text" as const, text: " plus the delivered tail" },
				],
			},
			{
				id: "a-clawed",
				role: "assistant" as const,
				parts: [{ type: "text" as const, text: "a clawed-back partial" }],
			},
		] satisfies NovaUIMessage[];

		const adopted = adoptTranscriptKeepingRicherLocal(stored, local);
		expect(adopted.map((m) => m.id)).toEqual(["u1", "a1"]);
		// Stored stays authoritative for user messages…
		expect(adopted[0]?.parts).toHaveLength(1);
		// …while a delivered answer the stored row lags is not truncated.
		expect(
			adopted[1]?.parts.map((p) => (p.type === "text" ? p.text : undefined)),
		).toEqual(["partial", " plus the delivered tail"]);
	});
});

describe("retireProjectAttachmentRefs", () => {
	it("preserves app-owned text/model metadata but removes all Project asset details", () => {
		const messages = [
			{
				id: "user-1",
				role: "user",
				parts: [{ type: "text", text: "Use the attached protocol" }],
				metadata: {
					attachments: [
						{
							assetId: asMediaAssetId(testUuid("source-asset")),
							kind: "pdf",
							filename: "source-client.pdf",
							mimeType: "application/pdf",
							title: "Source title",
							summary: "Source summary",
						},
					],
				},
			},
			{
				id: "assistant-1",
				role: "assistant",
				parts: [{ type: "text", text: "I can help." }],
				metadata: { model: "model-1" },
			},
		] satisfies NovaUIMessage[];

		const retired = retireProjectAttachmentRefs(messages);

		expect(retired[0]).toMatchObject({
			parts: [{ type: "text", text: "Use the attached protocol" }],
		});
		expect(retired[0].metadata).toBeUndefined();
		expect(retired[1].metadata).toEqual({ model: "model-1" });
		expect(JSON.stringify(retired)).not.toContain(testUuid("source-asset"));
		expect(JSON.stringify(retired)).not.toContain("source-client.pdf");
	});
});

describe("mergeRetainedUserTextSuffix", () => {
	it("keeps only an absent trailing user turn and reconstructs it without Project metadata", () => {
		const shared = {
			id: "shared-user",
			role: "user",
			parts: [{ type: "text", text: "Existing turn" }],
		} satisfies NovaUIMessage;
		const authoritative = [
			shared,
			{
				id: "destination-assistant",
				role: "assistant",
				parts: [{ type: "text", text: "Stored answer" }],
			},
		] satisfies NovaUIMessage[];
		const retainedLocal = [
			{
				id: "older-unshared-user",
				role: "user",
				parts: [{ type: "text", text: "Do not resurrect old history" }],
			},
			shared,
			{
				id: "optimistic-user",
				role: "user",
				parts: [{ type: "text", text: "Keep this unsaved request" }],
				metadata: {
					attachments: [
						{
							assetId: asMediaAssetId(testUuid("source-asset")),
							kind: "pdf",
							filename: "source-only.pdf",
							mimeType: "application/pdf",
						},
					],
				},
			},
		] satisfies NovaUIMessage[];

		const merged = mergeRetainedUserTextSuffix(authoritative, retainedLocal);

		expect(merged.map((message) => message.id)).toEqual([
			"shared-user",
			"destination-assistant",
			"optimistic-user",
		]);
		expect(merged.at(-1)).toEqual({
			id: "optimistic-user",
			role: "user",
			parts: [{ type: "text", text: "Keep this unsaved request" }],
		});
		expect(JSON.stringify(merged)).not.toContain(testUuid("source-asset"));
		expect(JSON.stringify(merged)).not.toContain("source-only.pdf");
		expect(JSON.stringify(merged)).not.toContain(
			"Do not resurrect old history",
		);
	});

	it("does not duplicate a trailing turn already present in the authoritative thread", () => {
		const turn = {
			id: "persisted-user",
			role: "user",
			parts: [{ type: "text", text: "Already saved" }],
		} satisfies NovaUIMessage;

		expect(mergeRetainedUserTextSuffix([turn], [turn])).toEqual([turn]);
	});
});

describe("chatCallbackCanPublish", () => {
	it("rejects stale and not-yet-authoritative Chat continuations", () => {
		const destination = { accessPhase: "authorized", scopeEpoch: 4 };

		expect(chatCallbackCanPublish(destination, 3, "ready")).toBe(false);
		expect(chatCallbackCanPublish(destination, 4, "pending")).toBe(false);
		expect(chatCallbackCanPublish(destination, 4, "failed")).toBe(false);
		expect(chatCallbackCanPublish(destination, 4, "ready")).toBe(true);
	});
});

describe("chatGenerationCanWrite", () => {
	it("fails closed for a held destination hydration, old epoch, or missing session", () => {
		const destination = {
			accessPhase: "authorized",
			projectCanEdit: true,
			scopeEpoch: 2,
		};

		expect(chatGenerationCanWrite(destination, 2, "pending")).toBe(false);
		expect(chatGenerationCanWrite(destination, 1, "ready")).toBe(false);
		expect(chatGenerationCanWrite(undefined, 2, "ready")).toBe(false);
		expect(chatGenerationCanWrite(destination, 2, "ready")).toBe(true);
	});

	it("uses Project authority while the initial-build lock keeps direct editors read-only", () => {
		const initialBuild = {
			accessPhase: "authorized",
			projectCanEdit: true,
			canEdit: false,
			scopeEpoch: 2,
		};

		expect(chatGenerationCanWrite(initialBuild, 2, "ready")).toBe(true);
		expect(
			chatGenerationCanWrite(
				{ ...initialBuild, projectCanEdit: false },
				2,
				"ready",
			),
		).toBe(false);
	});

	it("keeps a failed same-thread hydration unable to overwrite its stored transcript", () => {
		const destination = {
			accessPhase: "authorized",
			projectCanEdit: true,
			scopeEpoch: 2,
		};

		expect(chatGenerationCanWrite(destination, 2, "failed")).toBe(false);
	});
});
