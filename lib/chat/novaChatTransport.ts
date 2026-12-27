/**
 * Nova's chat transport: `WorkflowChatTransport` with the cold-resume replay
 * windowed by the CLIENT'S hydrated state (`lib/chat/hydratedStepFilter`).
 *
 * The public `reconnectToStream` override windows cold-resume replay,
 * which only the cold resume calls (`useChat`'s `resumeStream` on a page that
 * hydrated the barrier-persisted transcript). Its full-log replay pipes
 * through the hydrated-step skip filter, which reads the live Chat state at
 * the replay's `start` chunk — the moment the stream declares which message
 * it grows — so the window is always the client's own truth about that exact
 * message. NovaChat projects that saved prefix alongside the SDK's fresh
 * response. A cold SDK parser cannot recover it on its own.
 *
 * The transport's INTERNAL recovery — a POST whose response broke before the
 * `finish` chunk — deliberately does not pass through here: that client built
 * its message from the wire (nothing hydrated), so it needs every chunk it
 * hasn't counted, which is exactly the base class's cursor behavior
 * (`startIndex` = chunks received, from 0 when it got none). Setting
 * `initialStartIndex` on the constructor instead would rewind that path too
 * and permanently skip the receipts (`data-app-materialized`) and completed steps a
 * mid-send client never received.
 */

import type { WorkflowChatTransportOptions } from "@ai-sdk/workflow";
import { WorkflowChatTransport } from "@ai-sdk/workflow";
import type { UIMessage, UIMessageChunk } from "ai";
import {
	countHydratedSteps,
	createHydratedStepSkipFilter,
} from "./hydratedStepFilter";
import {
	type InputRoundReconciliation,
	inputRoundReconciliationSchema,
} from "./inputRound";
import {
	SourceAdmissionRejectionError,
	sourceAdmissionRejectionSchema,
} from "./sourceAdmission";

/** A cold GET resolves by thread, but the hydrated prefix and any partial
 * replay cursor belong to just one stream, even across same-run answers. */
export class ReplayStreamChangedError extends Error {
	constructor(
		readonly reason: "idle" | "stream-changed",
		cause?: unknown,
	) {
		super("This conversation has changed. Refreshing its latest state.", {
			cause,
		});
		this.name = "ReplayStreamChangedError";
	}
}

export class InputRoundReconciliationError extends Error {
	constructor(readonly reconciliation: InputRoundReconciliation) {
		super(
			"This conversation has already moved on. Refreshing its latest state.",
		);
		this.name = "InputRoundReconciliationError";
	}
}

/** The override keeps the base class's exact signature. `package.json`
 *  overrides the workflow package's pinned `ai` with Nova's own, so its chunk
 *  stream is the root `UIMessageChunk` and the filter only passes or drops. */
type WorkflowSend<UI_MESSAGE extends UIMessage> =
	WorkflowChatTransport<UI_MESSAGE>["sendMessages"];

type WorkflowReconnect<UI_MESSAGE extends UIMessage> =
	WorkflowChatTransport<UI_MESSAGE>["reconnectToStream"];

export type ReplaySeed<M extends UIMessage> = {
	saved: M;
	prefix: M;
};

type ReplayStart<M extends UIMessage> = {
	signal?: AbortSignal;
	seed?: ReplaySeed<M>;
};

export function pendingReplayPart(part: UIMessage["parts"][number]): boolean {
	return (
		"state" in part &&
		(part.state === "streaming" ||
			part.state === "input-streaming" ||
			part.state === "input-available" ||
			(part.state === "output-available" && part.preliminary === true))
	);
}

/** A legacy step boundary could precede retry cleanup. Rebuild that
 * entire step from its opens if the snapshot still holds pending parts.
 * A step from a previous stream is never available to replay here. */
function completedPrefix<M extends UIMessage>(
	message: M,
	seedOffset: number,
): M {
	const start = message.parts.findLastIndex(
		(part) => part.type === "step-start",
	);
	if (start < 0) return message;
	const pending = message.parts.slice(start + 1).some(pendingReplayPart);
	if (!pending || countHydratedSteps([message], message.id) <= seedOffset)
		return message;
	return { ...message, parts: message.parts.slice(0, start) };
}

/** Run after the workflow transport has consumed terminal framing, so a
 * refused request is not mistaken for a broken connection and reconnected.
 * Keep draining through finish: settlement/refund and target identity precede
 * the rejection, and must reach the Chat before its typed failure is surfaced. */
function sourceRejectionFilter() {
	let rejection: SourceAdmissionRejectionError | undefined;
	return new TransformStream<UIMessageChunk, UIMessageChunk>({
		transform(chunk, controller) {
			if (chunk.type === "data-source-rejection") {
				rejection = new SourceAdmissionRejectionError(
					sourceAdmissionRejectionSchema.parse(chunk.data),
				);
				return;
			}
			if (chunk.type === "finish" && rejection) throw rejection;
			controller.enqueue(chunk);
		},
		flush() {
			if (rejection) throw rejection;
		},
	});
}

export class NovaChatTransport<
	UI_MESSAGE extends UIMessage,
> extends WorkflowChatTransport<UI_MESSAGE> {
	// Start the SDK parser with an empty suffix even for a provider tool
	// that the SDK could otherwise carry over from the last message.
	readonly resumeStreamIsReplay = true;
	private readonly hydratedMessages: () => readonly UI_MESSAGE[];
	private replay?: ReplayStart<UI_MESSAGE>;
	private replayBarrier?: readonly UI_MESSAGE[];
	private hydratedStreamId?: string;

	constructor(
		options: WorkflowChatTransportOptions<UI_MESSAGE> & {
			hydratedStreamId?: string;
		},
		/** A fresh Chat starts with the stored transcript. When reattaching
		 * mid-turn, its display can also hold part of the next step. Only the
		 * server's barrier can establish which steps are complete. */
		hydratedMessages: () => readonly UI_MESSAGE[],
		replayBarrier?: readonly UI_MESSAGE[],
	) {
		const { hydratedStreamId, ...transportOptions } = options;
		const request = options.fetch ?? globalThis.fetch.bind(globalThis);
		super({
			...transportOptions,
			fetch: async (input, init) => {
				const expected = this.hydratedStreamId;
				const response = await request(input, init);
				// Check every cold GET, including recovery from a broken GET.
				// An idle thread sends a bare finish with no stream header.
				const actual = response.headers.get("x-workflow-run-id");
				if (expected && response.ok && actual !== expected) {
					const reason = actual === null ? "idle" : "stream-changed";
					try {
						await response.body?.cancel();
					} catch (cause) {
						throw new ReplayStreamChangedError(reason, cause);
					}
					throw new ReplayStreamChangedError(reason);
				}
				if (response.status === 409) {
					const body = await response
						.clone()
						.json()
						.catch(() => null);
					const sourceRejection =
						sourceAdmissionRejectionSchema.safeParse(body);
					if (sourceRejection.success) {
						await response.body?.cancel();
						throw new SourceAdmissionRejectionError(sourceRejection.data);
					}
					const parsed = inputRoundReconciliationSchema.safeParse(body);
					if (parsed.success) {
						await response.body?.cancel();
						throw new InputRoundReconciliationError(parsed.data);
					}
				}
				return response;
			},
		});
		this.hydratedStreamId = hydratedStreamId;
		this.hydratedMessages = hydratedMessages;
		this.replayBarrier = replayBarrier;
	}

	/** The first write of a replay names the assistant it replaces. Take its
	 * saved prefix once, never on a subsequent tool update or a new POST. */
	takeReplaySeed(messageId: string): ReplaySeed<UI_MESSAGE> | undefined {
		const replay = this.replay;
		this.replay = undefined;
		if (
			!replay ||
			replay.signal?.aborted ||
			replay.seed?.saved.id !== messageId
		)
			return;
		return replay.seed;
	}

	override async sendMessages(
		options: Parameters<WorkflowSend<UI_MESSAGE>>[0],
	): ReturnType<WorkflowSend<UI_MESSAGE>> {
		this.replay = undefined;
		this.replayBarrier = undefined;
		// A new POST and its own cursor recovery use a new stream id.
		this.hydratedStreamId = undefined;
		return (await super.sendMessages(options)).pipeThrough(
			sourceRejectionFilter(),
		);
	}

	override async reconnectToStream(
		options: Parameters<WorkflowReconnect<UI_MESSAGE>>[0],
	): ReturnType<WorkflowReconnect<UI_MESSAGE>> {
		const replay: ReplayStart<UI_MESSAGE> = {
			signal: options.abortSignal,
		};
		this.replay = replay;
		const barrier = this.replayBarrier;
		this.replayBarrier = undefined;
		const stream = await super.reconnectToStream(options);
		if (!stream) return stream;
		return stream.pipeThrough(sourceRejectionFilter()).pipeThrough(
			createHydratedStepSkipFilter<UIMessageChunk>((messageId, seedOffset) => {
				const messages = barrier ?? this.hydratedMessages();
				const message = messages.find(
					(message) => message.role === "assistant" && message.id === messageId,
				);
				if (!message) return [];
				replay.seed = {
					saved: message,
					prefix: completedPrefix(message, seedOffset),
				};
				return [replay.seed.prefix];
			}),
		);
	}
}
