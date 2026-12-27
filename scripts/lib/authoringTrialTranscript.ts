import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { withTrailingQuestionAnswer } from "@/lib/chat/inputRoundContinuation";
import { MODEL_CONTEXT_VERSION } from "@/lib/models";

/** Continuations can replay a question as a tool call only when the
 * recorded editor model matches the model handling the answer. */
export function editorTrialMessageMetadata(model: string) {
	return ({ part }: { part: { type: string } }) =>
		part.type === "start"
			? { model, contextVersion: MODEL_CONTEXT_VERSION }
			: undefined;
}

/** Fold the actual emitted SDK chunks. This makes the completed fixture
 * browsable; it does not exercise the HTTP stream/reconnect lifecycle. */
export async function foldTrialChunks(
	chunks: readonly UIMessageChunk[],
	seed?: UIMessage,
) {
	let message: UIMessage | null = null;
	const stream = new ReadableStream<UIMessageChunk>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
	for await (const snapshot of readUIMessageStream({
		message: seed,
		stream,
		terminateOnError: true,
	}))
		message = snapshot;
	return message;
}

export function trialConversationWithResponse(
	messages: readonly UIMessage[],
	response: UIMessage | null,
): UIMessage[] {
	if (!response) return [...messages];
	return messages.at(-1)?.id === response.id
		? [...messages.slice(0, -1), response]
		: [...messages, response];
}

/** Apply an ordinary answer to the exact server-produced question message. */
export function answerTrialQuestion<Metadata>(
	messages: readonly UIMessage<Metadata>[],
	toolCallId: string,
	answers: Record<string, string>,
): UIMessage<Metadata>[] {
	const result = withTrailingQuestionAnswer(messages, toolCallId, answers);
	if (!result)
		throw new Error("The saved transcript has no matching question.");
	return result;
}
