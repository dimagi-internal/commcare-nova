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
	let submitted = 0;
	let resumeHealPending = false;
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
			submitted++;
			resumeHealPending = redrive;
			const invitation = actionableRound();
			if (invitation) attempted.add(invitation.id);
		},
		markResuming() {
			resumeHealPending = true;
		},
		cancelResumeHeal() {
			resumeHealPending = false;
		},
		/** An empty close can mean a competing claim won. A committed
		 * invitation already proves this Chat can answer. Replacing it would
		 * discard the user's selections and the files staged with them. */
		takeResumeHeal(status: ChatStatus) {
			const pending = resumeHealPending;
			resumeHealPending = false;
			return pending && status === "ready" && !suspended && !actionableRound();
		},
		/** A GET that predates a newer POST cannot replace its transcript,
		 * even when that POST has already finished on the same Chat. */
		guardTranscriptRead() {
			const atStart = submitted;
			return () => atStart === submitted;
		},
		suspend() {
			suspended = true;
		},
		/** Called only for a deliberate answer action, never on request finish. */
		retryAnswer(toolCallId: string) {
			if (acceptsAnswer(toolCallId) && round) attempted.delete(round.id);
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
