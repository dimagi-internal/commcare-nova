import type { ChatStatus, UIMessage } from "ai";
import { v4 as uuidv4 } from "uuid";
import type { ExpiredBuildPause, InputRound } from "./inputRound";

export type InputRoundActivation = {
	runId?: string;
	holderNonce?: string;
	inputRound?: InputRound | null;
	legacyInputPause?: boolean;
	recoveryPending?: boolean;
	expiredBuildPause?: ExpiredBuildPause;
};

/** Apply an answer to the one pending call in the trailing assistant message.
 * The caller checks the invitation. Older messages may reuse the call ID. */
export function withTrailingQuestionAnswer<Metadata>(
	messages: readonly UIMessage<Metadata>[],
	toolCallId: string,
	output: unknown,
): UIMessage<Metadata>[] | null {
	const message = messages.at(-1);
	if (message?.role !== "assistant") return null;
	const calls = message.parts.filter(
		(part) =>
			part.type === "tool-askQuestions" && part.toolCallId === toolCallId,
	);
	const call = calls[0];
	if (
		calls.length !== 1 ||
		call.type !== "tool-askQuestions" ||
		call.state !== "input-available"
	)
		return null;
	const parts = message.parts.map((part) =>
		part === call
			? { ...call, state: "output-available" as const, output }
			: part,
	);
	return [...messages.slice(0, -1), { ...message, parts }];
}

/** Status is shared, but only the actor receiving the private holder nonce
 * can answer a pending invitation. Keep both on the Chat instance so a thread
 * switch or replay cannot inherit a prior run's authority. */
export function createInputRoundContinuation(initial: InputRoundActivation) {
	let round = initial.inputRound ?? null;
	let legacyInputPause = initial.legacyInputPause === true;
	let expiredBuildPause = initial.expiredBuildPause;
	let runId = expiredBuildPause ? undefined : initial.runId;
	let holderNonce = runId ? initial.holderNonce : undefined;
	const recoveryPending = initial.recoveryPending === true;
	let suspended = recoveryPending;
	let transcriptGeneration = 0;
	let resumeHealPending: "reconnect" | "redrive" | null = null;
	let reconciliation: "rejected" | "stream-changed" | null = null;
	const attempted = new Set<string>();
	const actionableRound = () =>
		!suspended && holderNonce && round?.state === "pending" ? round : null;
	const acceptsAnswer = (toolCallId: string) => {
		const invitation = actionableRound();
		return (
			invitation?.kind === "questions" &&
			invitation.toolCallIds.includes(toolCallId)
		);
	};
	return {
		// Never derive a React key from the private holder nonce.
		activationId: uuidv4(),
		recoveryPending,
		get runId() {
			return runId;
		},
		get requestIdentity() {
			return {
				runId,
				holderNonce,
				inputRoundId: actionableRound()?.id,
				expiredBuildPauseId: expiredBuildPause?.id,
			};
		},
		beginRun(id: string) {
			// Even a same-run replay must prove ownership afresh. Only the
			// answering actor gets the private frame following data-run-id.
			runId = id;
			holderNonce = undefined;
			legacyInputPause = false;
			expiredBuildPause = undefined;
			if (round?.state === "pending") round = null;
		},
		receiveHolder(nonce: string) {
			if (runId) holderNonce = nonce;
		},
		get round() {
			return round;
		},
		get actionableRound() {
			return actionableRound();
		},
		get observingPause() {
			return !holderNonce && (round?.state === "pending" || legacyInputPause);
		},
		get canContinueReview() {
			return (
				actionableRound()?.kind === "review" ||
				(!suspended && round === null && expiredBuildPause?.kind === "review")
			);
		},
		get expiredBuildPause() {
			return expiredBuildPause;
		},
		get requiresReconciliation() {
			return suspended;
		},
		get awaitsTypedMessage() {
			return (
				!suspended &&
				!!holderNonce &&
				((round?.state === "pending" && round.kind === "message") ||
					(round === null && legacyInputPause))
			);
		},
		adopt(next: InputRound | null) {
			legacyInputPause = false;
			expiredBuildPause = undefined;
			// A cold replay can include the old pending receipt before its
			// consumption. Never downgrade an already-consumed invitation.
			if (round?.id === next?.id && round?.state === "consumed") return;
			round = next;
		},
		acceptsAnswer,
		markSubmitted(redrive = false) {
			transcriptGeneration++;
			resumeHealPending = redrive ? "redrive" : null;
			const invitation = actionableRound();
			if (invitation) attempted.add(invitation.id);
		},
		markResuming() {
			resumeHealPending = "reconnect";
		},
		cancelResumeHeal() {
			resumeHealPending = null;
		},
		/** A replay can ask for an authoritative refresh, lose its finish,
		 * then find a different stream on the cursor GET. Honor the server's
		 * decision once. An idle cursor after a terminal failure must not
		 * restart a cancelled refresh and erase that failure. */
		reconcileOnClose(reason: "rejected" | "idle" | "stream-changed") {
			if (reason === "idle" && resumeHealPending !== "reconnect") return;
			if (reason !== "rejected" && suspended) return;
			suspended = true;
			reconciliation = reason === "rejected" ? "rejected" : "stream-changed";
		},
		takeReconciliation() {
			const reason = reconciliation;
			reconciliation = null;
			return reason;
		},
		/** An empty close can mean a competing claim won. A fresh restart
		 * can commit a new invitation, but a replay can show a historical
		 * one that another tab has already answered. Recheck the latter. */
		takeResumeHeal(status: ChatStatus) {
			const pending = resumeHealPending;
			resumeHealPending = null;
			return (
				status === "ready" &&
				!suspended &&
				(pending === "reconnect" ||
					(pending === "redrive" && !actionableRound()))
			);
		},
		/** Restore the complete persisted transcript without remounting a
		 * still-current card. Retain local answers to individual tools while
		 * the rest of the round is waiting for input. A changed invitation
		 * must instead go through normal authoritative activation. */
		reconcileReplay<M extends UIMessage>(
			stored: {
				run_id: string;
				holder_nonce?: string;
				input_round?: InputRound | null;
				messages: readonly M[];
			},
			local: readonly M[],
		): M[] | null {
			const live = actionableRound();
			if (
				!live ||
				stored.run_id !== runId ||
				stored.holder_nonce !== holderNonce ||
				stored.input_round?.state !== "pending" ||
				stored.input_round.id !== live.id
			)
				return null;
			const current = local.find(
				(message) => message.id === live.assistantMessageId,
			);
			return stored.messages.map((message) => {
				if (
					!current ||
					message.id !== current.id ||
					message.role !== "assistant"
				)
					return message;
				return {
					...message,
					parts: message.parts.map((part) => {
						if (
							part.type !== "tool-askQuestions" ||
							part.state !== "input-available" ||
							!live.toolCallIds.includes(part.toolCallId)
						)
							return part;
						return (
							current.parts.find(
								(answer) =>
									answer.type === "tool-askQuestions" &&
									answer.toolCallId === part.toolCallId &&
									answer.state === "output-available",
							) ?? part
						);
					}),
				};
			});
		},
		/** A newer POST or explicit refresh of this conversation takes
		 * priority even after it has finished. Navigation to another thread
		 * retires this Chat only once the other thread is available. */
		guardTranscriptRead({ refresh = false } = {}) {
			if (refresh) transcriptGeneration++;
			const atStart = transcriptGeneration;
			return () => atStart === transcriptGeneration;
		},
		suspend() {
			suspended = true;
		},
		/** SDK addToolOutput locates the first call id in the transcript.
		 * Recovery can repeat a failed call. Only the invited assistant owns
		 * this answer, and only after the transport has finished its writes. */
		answerQuestion<Metadata>(
			messages: readonly UIMessage<Metadata>[],
			toolCallId: string,
			output: unknown,
		): UIMessage<Metadata>[] | null {
			if (
				!acceptsAnswer(toolCallId) ||
				!round ||
				messages.at(-1)?.id !== round.assistantMessageId
			)
				return null;
			const answered = withTrailingQuestionAnswer(messages, toolCallId, output);
			if (answered) attempted.delete(round.id);
			return answered;
		},
		/** A lease renewal can fail after the server saves the reply.
		 * Offer a deliberate submission on hydration, never a passive POST.
		 * Never include an intervening user turn. It can be another editor's
		 * queued instruction and would turn a free answer into a paid send. */
		hasSavedAnswers(messages: readonly UIMessage[]) {
			const invitation = actionableRound();
			if (!invitation || attempted.has(invitation.id)) return false;
			return answeredInputRound(messages, invitation);
		},
		claimAutomatic(messages: readonly UIMessage[]): boolean {
			const invitation = actionableRound();
			if (!invitation || !answeredInputRound(messages, invitation))
				return false;
			if (attempted.has(invitation.id)) return false;
			attempted.add(invitation.id);
			return true;
		},
	};
}

export type InputRoundContinuation = ReturnType<
	typeof createInputRoundContinuation
>;

export function answeredInputRound(
	messages: readonly UIMessage[],
	round: InputRound | null,
): boolean {
	if (
		round?.state !== "pending" ||
		round.kind !== "questions" ||
		round.toolCallIds.length === 0
	)
		return false;
	const last = messages.at(-1);
	if (last?.role !== "assistant" || last.id !== round.assistantMessageId)
		return false;
	return round.toolCallIds.every((id) => {
		const parts = last.parts.filter(
			(part) => part.type === "tool-askQuestions" && part.toolCallId === id,
		);
		return (
			parts.length === 1 &&
			"state" in parts[0] &&
			parts[0].state === "output-available"
		);
	});
}
