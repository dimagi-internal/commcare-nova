// @vitest-environment happy-dom

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InputRound } from "@/lib/chat/inputRound";
import { createInputRoundContinuation } from "@/lib/chat/inputRoundContinuation";
import { AskQuestionsCard } from "./AskQuestionsCard";
import { ChatMessage } from "./ChatMessage";

afterEach(cleanup);
const input = {
	header: "Visit details",
	questions: [
		{ question: "Who will use it?", options: [] },
		{ question: "Where will they work?", options: [] },
	],
};
function answerRoute() {
	return { current: null as ((text: string) => void) | null };
}
function currentAnswer(route: ReturnType<typeof answerRoute>) {
	if (!route.current)
		throw new Error("Committed card did not register the answer route");
	return route.current;
}

describe("AskQuestionsCard committed composer binding", () => {
	it("leaves the composer available for an empty historical question round", () => {
		const pendingAnswerRef = answerRoute();
		const addToolOutput = vi.fn();
		const view = render(
			<AskQuestionsCard
				toolCallId="empty"
				input={{ header: "Workflow complete", questions: [] }}
				state="input-available"
				pendingAnswerRef={pendingAnswerRef}
				addToolOutput={addToolOutput}
			/>,
		);
		expect(pendingAnswerRef.current).toBeNull();
		expect(view.queryByText("Question 1 of 0")).toBeNull();
		expect(addToolOutput).not.toHaveBeenCalled();
	});

	it("retires the typed route while disabled and resumes partial answers exactly once", () => {
		const pendingAnswerRef = answerRoute();
		const addToolOutput = vi.fn();
		const props = {
			toolCallId: "round",
			input,
			state: "input-available",
			pendingAnswerRef,
			addToolOutput,
		};
		const view = render(<AskQuestionsCard {...props} />);
		act(() => currentAnswer(pendingAnswerRef)("Nurses"));
		view.rerender(<AskQuestionsCard {...props} disabled />);
		expect(pendingAnswerRef.current).toBeNull();
		expect(addToolOutput).not.toHaveBeenCalled();
		view.rerender(<AskQuestionsCard {...props} />);
		const finalAnswer = currentAnswer(pendingAnswerRef);
		act(() => {
			finalAnswer("Clinics");
			finalAnswer("Duplicate completion");
		});
		expect(addToolOutput).toHaveBeenCalledExactlyOnceWith({
			tool: "askQuestions",
			toolCallId: "round",
			output: { "0": "User Responded: Nurses", "1": "User Responded: Clinics" },
		});
		expect(pendingAnswerRef.current).toBeNull();
	});

	it("accepts fresh answers when a timed-out invitation restores the same card without a reload", () => {
		const pendingAnswerRef = answerRoute();
		const addToolOutput = vi.fn();
		const round: InputRound = {
			id: "expired",
			kind: "questions",
			assistantMessageId: "message",
			toolCallIds: ["ask"],
			state: "pending",
			acceptedStreamId: null,
		};
		const original = createInputRoundContinuation({
			runId: "first",
			holderNonce: "first-holder",
			inputRound: round,
		});
		const card = (owner: typeof original) => (
			<ChatMessage
				message={{
					id: round.assistantMessageId,
					role: "assistant",
					parts: [
						{
							type: "tool-askQuestions",
							toolCallId: "ask",
							input,
							state: "input-available",
						},
					],
				}}
				questionActivationId={owner.activationId}
				pendingQuestionToolCallIds={owner.actionableRound?.toolCallIds}
				pendingAnswerRef={pendingAnswerRef}
				addToolOutput={addToolOutput}
			/>
		);
		const view = render(card(original));
		act(() => currentAnswer(pendingAnswerRef)("Nurses"));
		const staleAnswer = currentAnswer(pendingAnswerRef);
		act(() => staleAnswer("Clinics"));
		expect(addToolOutput).toHaveBeenCalledTimes(1);
		expect(pendingAnswerRef.current).toBeNull();

		// Reconciliation replaces the Chat, retaining the message and tool IDs.
		const restored = createInputRoundContinuation({
			expiredBuildPause: { kind: "questions", id: round.id },
		});
		view.rerender(card(restored));
		expect(pendingAnswerRef.current).toBeNull();
		restored.beginRun("renewed");
		restored.receiveHolder("new-holder");
		restored.adopt({ ...round, id: "renewed-round" });
		view.rerender(card(restored));
		act(() => staleAnswer("Obsolete"));
		act(() => currentAnswer(pendingAnswerRef)("Coaches"));
		expect(addToolOutput).toHaveBeenCalledTimes(1);
		act(() => currentAnswer(pendingAnswerRef)("Schools"));
		expect(addToolOutput).toHaveBeenCalledTimes(2);
		expect(addToolOutput).toHaveBeenLastCalledWith({
			tool: "askQuestions",
			toolCallId: "ask",
			output: {
				"0": "User Responded: Coaches",
				"1": "User Responded: Schools",
			},
		});
		expect(pendingAnswerRef.current).toBeNull();
	});

	it("cleans up its route without removing a later committed card's registration", () => {
		const pendingAnswerRef = answerRoute();
		const addToolOutput = vi.fn();
		const first = render(
			<AskQuestionsCard
				toolCallId="first"
				input={input}
				state="input-available"
				pendingAnswerRef={pendingAnswerRef}
				addToolOutput={addToolOutput}
			/>,
		);
		const firstRoute = currentAnswer(pendingAnswerRef);
		const second = render(
			<AskQuestionsCard
				toolCallId="second"
				input={input}
				state="input-available"
				pendingAnswerRef={pendingAnswerRef}
				addToolOutput={addToolOutput}
			/>,
		);
		const secondRoute = currentAnswer(pendingAnswerRef);
		expect(secondRoute).not.toBe(firstRoute);
		first.unmount();
		expect(pendingAnswerRef.current).toBe(secondRoute);
		second.unmount();
		expect(pendingAnswerRef.current).toBeNull();
		expect(addToolOutput).not.toHaveBeenCalled();
	});
});
