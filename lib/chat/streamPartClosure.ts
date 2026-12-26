/**
 * Open-part tracking for the chat route's turn-retry loop — what makes an
 * aborted attempt END CLEANLY on the wire instead of littering the transcript.
 *
 * The UI message protocol has no "discard that" instruction, and the client's
 * stream processor accumulates every part of one response into ONE assistant
 * message — so when a transient provider failure aborts attempt N mid-part,
 * the retried attempt's content lands in the same message, after attempt N's
 * dangling parts. Left unclosed, those parts render stuck (a text part
 * forever in its streaming state, a tool card forever pending), on the live
 * client and on every future replay of the chunk log.
 *
 * The tracker mirrors the client's part-lifetime bookkeeping over the chunks
 * the route forwards; at retry time `closures()` returns the chunks that
 * close everything currently open — `text-end`/`reasoning-end` for open
 * streaming parts, a `tool-output-error` for tool calls the failure orphaned
 * (the retry re-plans against committed state), and a single `finish-step`
 * so persistence and replay agree on the boundary. The result reads as a step that
 * stopped, followed by the retried step — one message, nothing dangling.
 */

import type { UIMessageChunk } from "ai";

type StepFinish = Extract<UIMessageChunk, { type: "finish-step" }>;

/** The message shown on a tool card whose call the aborted attempt orphaned. */
const INTERRUPTED_TOOL_MESSAGE =
	"Interrupted by a temporary provider error. Retried automatically.";

export interface OpenPartTracker {
	/** Observe every SA chunk the route forwards, in order. */
	observe(chunk: UIMessageChunk): void;
	hasOpenParts(): boolean;
	/** Recognize cleanup for a skipped input, including the starts that
	 * Workflow synthesizes when an old log closes a part after finish-step. */
	isLateClosure(chunk: UIMessageChunk): boolean;
	/**
	 * The chunks that cleanly close everything currently open, in safe order
	 * (parts first, then the step). Resets the tracker — the retried attempt
	 * starts from a clean slate, exactly like the client does.
	 */
	closures(toolErrorText?: string, boundary?: StepFinish): UIMessageChunk[];
}

export function createOpenPartTracker(): OpenPartTracker {
	const openText = new Set<string>();
	const openReasoning = new Set<string>();
	const openToolCalls = new Set<string>();
	let stepOpen = false;

	function observe(chunk: UIMessageChunk): void {
		switch (chunk.type) {
			case "start-step":
				stepOpen = true;
				break;
			case "finish-step":
				stepOpen = false;
				break;
			case "text-start":
				openText.add(chunk.id);
				break;
			case "text-end":
				openText.delete(chunk.id);
				break;
			case "reasoning-start":
				openReasoning.add(chunk.id);
				break;
			case "reasoning-end":
				openReasoning.delete(chunk.id);
				break;
			/* A tool part stays open from its first input chunk until an output
			 * (or input error) closes it — `tool-input-available` only completes
			 * the INPUT; the card still awaits a result. */
			case "tool-input-start":
			case "tool-input-available":
				openToolCalls.add(chunk.toolCallId);
				break;
			case "tool-input-error":
			case "tool-output-denied":
			case "tool-output-error":
				openToolCalls.delete(chunk.toolCallId);
				break;
			case "tool-output-available":
				if (!chunk.preliminary) openToolCalls.delete(chunk.toolCallId);
				break;
			default:
				break;
		}
	}

	function hasOpenParts(): boolean {
		return (
			openText.size > 0 || openReasoning.size > 0 || openToolCalls.size > 0
		);
	}

	function isLateClosure(chunk: UIMessageChunk): boolean {
		switch (chunk.type) {
			case "text-start":
			case "text-end":
				return openText.has(chunk.id);
			case "reasoning-start":
			case "reasoning-end":
				return openReasoning.has(chunk.id);
			case "tool-output-error":
				return openToolCalls.has(chunk.toolCallId);
			default:
				return false;
		}
	}

	function closures(
		toolErrorText = INTERRUPTED_TOOL_MESSAGE,
		boundary?: StepFinish,
	): UIMessageChunk[] {
		const out: UIMessageChunk[] = [];
		for (const id of openText) {
			out.push({ type: "text-end", id } as UIMessageChunk);
		}
		for (const id of openReasoning) {
			out.push({ type: "reasoning-end", id } as UIMessageChunk);
		}
		for (const toolCallId of openToolCalls) {
			out.push({
				type: "tool-output-error",
				toolCallId,
				errorText: toolErrorText,
			} as UIMessageChunk);
		}
		if (boundary || stepOpen || out.length > 0) {
			out.push(boundary ?? { type: "finish-step" });
		}
		openText.clear();
		openReasoning.clear();
		openToolCalls.clear();
		stepOpen = false;
		return out;
	}

	return { observe, hasOpenParts, isLateClosure, closures };
}
