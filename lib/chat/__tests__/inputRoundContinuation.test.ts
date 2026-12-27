import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import type { InputRound } from "../inputRound";
import {
	answeredInputRound,
	createInputRoundContinuation,
} from "../inputRoundContinuation";

const actor = { runId: "run-a", holderNonce: "private" };
const round: InputRound = {
	id: "round-a",
	kind: "questions",
	assistantMessageId: "assistant-a",
	toolCallIds: ["ask-a"],
	state: "pending",
	acceptedStreamId: null,
};
const answer = {
	type: "tool-askQuestions" as const,
	state: "output-available" as const,
	toolCallId: "ask-a",
	input: { questions: [{ question: "Where?", options: [] }], header: "Place" },
	output: { "0": "Clinics" },
};
const transcript: UIMessage[] = [
	{ id: "assistant-a", role: "assistant", parts: [answer] },
];
const pendingCard = {
	id: "assistant-a",
	role: "assistant" as const,
	parts: [{ ...answer, state: "input-available" as const, output: undefined }],
};

describe("server-owned input invitation", () => {
	it.each(["idle", "stream-changed"] as const)(
		"gives the server's refresh request priority over a later %s cursor",
		(reason) => {
			const continuation = createInputRoundContinuation({
				...actor,
				inputRound: round,
			});
			continuation.markResuming();
			continuation.reconcileOnClose("rejected");
			continuation.reconcileOnClose(reason);
			continuation.cancelResumeHeal();
			expect(continuation.acceptsAnswer("ask-a")).toBe(false);
			expect(continuation.takeResumeHeal("error")).toBe(false);
			expect(continuation.takeReconciliation()).toBe("rejected");
			expect(continuation.takeReconciliation()).toBeNull();
		},
	);

	it("preserves a reported terminal failure on idle but refreshes a successor stream", () => {
		const continuation = createInputRoundContinuation(actor);
		continuation.markResuming();
		continuation.cancelResumeHeal();
		continuation.reconcileOnClose("idle");
		expect(continuation.requiresReconciliation).toBe(false);
		expect(continuation.takeReconciliation()).toBeNull();
		continuation.reconcileOnClose("stream-changed");
		expect(continuation.takeReconciliation()).toBe("stream-changed");
	});

	it("blocks a stale answer until an ordinary idle close has refreshed the thread", () => {
		const continuation = createInputRoundContinuation({
			...actor,
			inputRound: round,
		});
		continuation.markResuming();
		continuation.reconcileOnClose("idle");
		expect(continuation.acceptsAnswer("ask-a")).toBe(false);
		continuation.cancelResumeHeal();
		expect(continuation.takeReconciliation()).toBe("stream-changed");
	});
	it("keeps a pending recovery through an unsuccessful switch but yields to an explicit refresh and a send", () => {
		const continuation = createInputRoundContinuation({});
		const recovery = continuation.guardTranscriptRead();
		const switchAway = continuation.guardTranscriptRead({ refresh: false });
		expect(switchAway()).toBe(true);
		expect(recovery()).toBe(true);
		const refresh = continuation.guardTranscriptRead({ refresh: true });
		expect(recovery()).toBe(false);
		expect(switchAway()).toBe(false);
		expect(refresh()).toBe(true);
		continuation.markSubmitted();
		expect(refresh()).toBe(false);
	});

	it.each(["redrive", "reconnect"] as const)(
		"checks a clean %s once and distinguishes a fresh invitation from a replay",
		(source) => {
			const continuation = createInputRoundContinuation({});
			const begin = () =>
				source === "redrive"
					? continuation.markSubmitted(true)
					: continuation.markResuming();
			begin();
			expect(continuation.takeResumeHeal("ready")).toBe(true);
			expect(continuation.takeResumeHeal("ready")).toBe(false);
			const readIsCurrent = continuation.guardTranscriptRead();
			expect(readIsCurrent()).toBe(true);
			continuation.markSubmitted();
			expect(readIsCurrent()).toBe(false);
			expect(continuation.takeResumeHeal("ready")).toBe(false);
			begin();
			expect(continuation.takeResumeHeal("error")).toBe(false);
			begin();
			continuation.cancelResumeHeal();
			expect(continuation.takeResumeHeal("ready")).toBe(false);
			begin();
			continuation.beginRun(actor.runId);
			continuation.receiveHolder(actor.holderNonce);
			continuation.adopt(round);
			expect(continuation.takeResumeHeal("ready")).toBe(source === "reconnect");
			expect(continuation.acceptsAnswer("ask-a")).toBe(true);
			begin();
			continuation.suspend();
			expect(continuation.takeResumeHeal("ready")).toBe(false);
			expect(continuation.requiresReconciliation).toBe(true);
		},
	);

	it("preserves a partial answer only under the same pending invitation and holder", () => {
		const continuation = createInputRoundContinuation({
			...actor,
			inputRound: round,
		});
		const stored = {
			run_id: actor.runId,
			holder_nonce: actor.holderNonce,
			input_round: round,
			messages: [
				{
					...transcript[0],
					parts: [
						{ type: "step-start" as const },
						{ ...answer, state: "input-available" as const, output: undefined },
					],
				},
			],
		};
		expect(
			continuation.reconcileReplay<UIMessage>(stored, transcript)?.[0]?.parts,
		).toEqual([{ type: "step-start" }, answer]);
		for (const update of [
			{ run_id: "other" },
			{ holder_nonce: "other" },
			{ input_round: null },
			{ input_round: { ...round, id: "new" } },
			{
				input_round: {
					...round,
					state: "consumed" as const,
					acceptedStreamId: "next",
				},
			},
		]) {
			expect(
				continuation.reconcileReplay<UIMessage>(
					{ ...stored, ...update },
					transcript,
				),
			).toBeNull();
		}
	});

	it.each(["questions", "message", "review"] as const)(
		"shares a %s pause without granting a teammate control on load, switch or replay",
		(kind) => {
			const pending = { ...round, kind };
			const observer = createInputRoundContinuation({
				runId: actor.runId,
				inputRound: pending,
			});
			const stream = createInputRoundContinuation({
				...actor,
				inputRound: pending,
			});
			expect(stream.actionableRound).toEqual(pending);
			expect(stream.requestIdentity).toEqual({
				...actor,
				inputRoundId: pending.id,
			});
			// The observer's replay gets the shared run and round, with no private nonce.
			stream.beginRun(actor.runId);
			stream.adopt(pending);
			for (const continuation of [observer, stream]) {
				expect(continuation.round).toEqual(pending);
				expect(continuation.observingPause).toBe(true);
				expect(continuation.actionableRound).toBeNull();
				expect(continuation.requestIdentity.inputRoundId).toBeUndefined();
				expect(continuation.awaitsTypedMessage).toBe(false);
				expect(continuation.canContinueReview).toBe(false);
				expect(continuation.acceptsAnswer("ask-a")).toBe(false);
				expect(
					continuation.answerQuestion([pendingCard], "ask-a", answer.output),
				).toBeNull();
				expect(continuation.claimAutomatic(transcript)).toBe(false);
			}
			stream.beginRun("new");
			stream.receiveHolder("new-private");
			stream.adopt(pending);
			expect(stream.observingPause).toBe(false);
			expect(stream.awaitsTypedMessage).toBe(kind === "message");
			expect(stream.canContinueReview).toBe(kind === "review");
			expect(stream.acceptsAnswer("ask-a")).toBe(kind === "questions");
			expect(stream.claimAutomatic(transcript)).toBe(kind === "questions");
			stream.suspend();
			expect(stream.actionableRound).toBeNull();
			expect(stream.canContinueReview).toBe(false);
		},
	);

	it("never grants an automatic send from answered transcript shape alone", () => {
		const continuation = createInputRoundContinuation(actor);
		expect(continuation.acceptsAnswer("ask-a")).toBe(false);
		expect(continuation.claimAutomatic(transcript)).toBe(false);
		continuation.adopt(round);
		expect(continuation.acceptsAnswer("ask-a")).toBe(true);
		expect(continuation.claimAutomatic(transcript)).toBe(true);
		// A successful empty/replayed response need not contain any framing.
		expect(continuation.claimAutomatic(transcript)).toBe(false);
	});

	it("requires the exact message and every uniquely identified answered call", () => {
		expect(
			answeredInputRound(transcript, { ...round, assistantMessageId: "other" }),
		).toBe(false);
		expect(
			answeredInputRound(transcript, {
				...round,
				toolCallIds: ["ask-a", "ask-b"],
			}),
		).toBe(false);
		expect(
			answeredInputRound(
				[{ ...transcript[0], parts: [answer, answer] }],
				round,
			),
		).toBe(false);
		expect(
			answeredInputRound(
				[
					{
						...transcript[0],
						parts: [{ ...answer, state: "input-available", output: undefined }],
					},
				],
				round,
			),
		).toBe(false);
		expect(
			answeredInputRound(
				[
					...transcript,
					{
						id: "user",
						role: "user",
						parts: [{ type: "text", text: "Another turn" }],
					},
				],
				round,
			),
		).toBe(false);
	});

	it("a text or review pause cannot resubmit an earlier answered card even without steps", () => {
		const continuation = createInputRoundContinuation({
			...actor,
			inputRound: round,
		});
		expect(continuation.claimAutomatic(transcript)).toBe(true);
		for (const kind of ["message", "review"] as const) {
			continuation.adopt({
				...round,
				id: `round-${kind}`,
				kind,
				toolCallIds: [],
			});
			expect(
				continuation.claimAutomatic([
					{
						...transcript[0],
						parts: [
							answer,
							{ type: "text", text: "Please send the reference file." },
						],
					},
				]),
			).toBe(false);
			expect(continuation.acceptsAnswer("ask-a")).toBe(false);
		}
	});

	it("consumption survives replay and only a new question round enables a new automatic send", () => {
		const continuation = createInputRoundContinuation({
			...actor,
			inputRound: {
				...round,
				state: "consumed",
				acceptedStreamId: "stream-a",
			},
		});
		continuation.adopt(round);
		expect(
			continuation.answerQuestion([pendingCard], "ask-a", answer.output),
		).toBeNull();
		expect(continuation.claimAutomatic(transcript)).toBe(false);
		continuation.adopt({ ...round, id: "round-b", toolCallIds: ["ask-b"] });
		const next = [
			{ ...transcript[0], parts: [answer, { ...answer, toolCallId: "ask-b" }] },
		];
		expect(continuation.claimAutomatic(next)).toBe(true);
		expect(continuation.claimAutomatic(next)).toBe(false);
	});

	it("offers a saved reply once to the holder of a still pending question", () => {
		const owner = createInputRoundContinuation({ ...actor, inputRound: round });
		const observer = createInputRoundContinuation({
			runId: actor.runId,
			inputRound: round,
		});
		const withLaterInstruction: UIMessage[] = [
			...transcript,
			{
				id: "other-editor",
				role: "user",
				parts: [{ type: "text", text: "Add the other clinic" }],
			},
		];
		expect(owner.hasSavedAnswers([pendingCard])).toBe(false);
		expect(observer.hasSavedAnswers(transcript)).toBe(false);
		expect(owner.hasSavedAnswers(transcript)).toBe(true);
		expect(owner.hasSavedAnswers(withLaterInstruction)).toBe(false);
		owner.markSubmitted();
		expect(owner.hasSavedAnswers(transcript)).toBe(false);
		owner.adopt({ ...round, id: "another", assistantMessageId: "next" });
		expect(owner.hasSavedAnswers(transcript)).toBe(false);
	});

	it("manual and attachment-bearing submissions consume the same automatic attempt", () => {
		const continuation = createInputRoundContinuation({
			...actor,
			inputRound: round,
		});
		continuation.markSubmitted();
		expect(continuation.claimAutomatic(transcript)).toBe(false);
		expect(continuation.round).toEqual(round);
		// An explicit retry can still send this pending id; only automation stops.
		expect(continuation.acceptsAnswer("ask-a")).toBe(true);
	});

	it("permits deliberate answer retries only while the same question is pending", () => {
		const continuation = createInputRoundContinuation({
			...actor,
			inputRound: round,
		});
		expect(continuation.claimAutomatic(transcript)).toBe(true);
		expect(
			continuation.answerQuestion([pendingCard], "different", answer.output),
		).toBeNull();
		expect(continuation.claimAutomatic(transcript)).toBe(false);
		expect(
			continuation.answerQuestion([pendingCard], "ask-a", answer.output),
		).toEqual(transcript);
		expect(continuation.claimAutomatic(transcript)).toBe(true);
		continuation.suspend();
		expect(
			continuation.answerQuestion([pendingCard], "ask-a", answer.output),
		).toBeNull();
		expect(continuation.claimAutomatic(transcript)).toBe(false);
		expect(continuation.acceptsAnswer("ask-a")).toBe(false);
	});

	it("requires the invited assistant and a single open card, then sends only after all cards have answers", () => {
		const owner = createInputRoundContinuation({
			...actor,
			inputRound: { ...round, toolCallIds: ["ask-a", "ask-b"] },
		});
		const first = pendingCard.parts[0];
		const two = {
			...pendingCard,
			parts: [first, { ...first, toolCallId: "ask-b" }],
		};
		for (const invalid of [
			{ ...two, id: "another-message" },
			{ ...two, parts: [first, first] },
			{ ...two, parts: [answer] },
		])
			expect(
				owner.answerQuestion([invalid], "ask-a", answer.output),
			).toBeNull();
		const partial = owner.answerQuestion([two], "ask-b", answer.output);
		if (!partial) throw new Error("Expected the first card answer");
		expect(owner.claimAutomatic(partial)).toBe(false);
		const all = owner.answerQuestion(partial, "ask-a", answer.output);
		if (!all) throw new Error("Expected the remaining card answer");
		expect(owner.claimAutomatic(all)).toBe(true);
		expect(owner.claimAutomatic(all)).toBe(false);
		expect(two.parts[0].state).toBe("input-available");
	});

	it("a verified legacy pause allows deliberate text but grants no card or automatic authority", () => {
		const observer = createInputRoundContinuation({
			runId: actor.runId,
			legacyInputPause: true,
		});
		expect(observer.observingPause).toBe(true);
		expect(observer.awaitsTypedMessage).toBe(false);
		const continuation = createInputRoundContinuation({
			...actor,
			legacyInputPause: true,
		});
		expect(continuation.awaitsTypedMessage).toBe(true);
		expect(continuation.acceptsAnswer("ask-a")).toBe(false);
		expect(continuation.claimAutomatic(transcript)).toBe(false);
		continuation.adopt(round);
		expect(continuation.awaitsTypedMessage).toBe(false);
		continuation.adopt(null);
		expect(continuation.awaitsTypedMessage).toBe(false);
	});
});
