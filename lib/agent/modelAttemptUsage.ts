import {
	APICallError,
	type LanguageModel,
	type LanguageModelUsage,
	wrapLanguageModel,
} from "ai";
import { z } from "zod";

const count = z.int().nonnegative();
const terminalResponse = z.object({
	response: z.object({
		usage: z
			.object({
				input_tokens: count,
				output_tokens: count,
				total_tokens: count.optional(),
				input_tokens_details: z
					.object({
						cached_tokens: count.nullish(),
						cache_write_tokens: count.nullish(),
					})
					.nullish(),
				output_tokens_details: z
					.object({ reasoning_tokens: count.nullish() })
					.nullish(),
			})
			.nullish(),
	}),
});

/** An accounting failure, distinct from an unavailable provider response. */
export class InvalidModelUsageError extends Error {
	constructor() {
		super("Nova couldn't verify the usage reported for this request.");
		this.name = "InvalidModelUsageError";
	}
}

/** Validate each terminal receipt before the SDK discards the reported total.
 * Only failed attempts need a separate copy and only their counters survive. */
function failureUsage(event: unknown): LanguageModelUsage | undefined {
	if (
		typeof event !== "object" ||
		event === null ||
		!("type" in event) ||
		(event.type !== "response.failed" &&
			event.type !== "response.completed" &&
			event.type !== "response.incomplete")
	)
		return;
	const parsed = terminalResponse.safeParse(event);
	if (!parsed.success) throw new InvalidModelUsageError();
	const usage = parsed.data.response.usage;
	if (!usage) return;
	const inputTokens = usage.input_tokens;
	const outputTokens = usage.output_tokens;
	const cacheReadTokens = usage.input_tokens_details?.cached_tokens ?? 0;
	const cacheWriteTokens =
		usage.input_tokens_details?.cache_write_tokens ?? undefined;
	const reasoningTokens = usage.output_tokens_details?.reasoning_tokens ?? 0;
	const noCacheTokens = inputTokens - cacheReadTokens - (cacheWriteTokens ?? 0);
	const totalTokens = inputTokens + outputTokens;
	if (
		noCacheTokens < 0 ||
		reasoningTokens > outputTokens ||
		!Number.isSafeInteger(totalTokens) ||
		(usage.total_tokens !== undefined && usage.total_tokens !== totalTokens)
	)
		throw new InvalidModelUsageError();
	if (event.type !== "response.failed") return;
	return {
		inputTokens,
		outputTokens,
		totalTokens,
		inputTokenDetails: { noCacheTokens, cacheReadTokens, cacheWriteTokens },
		outputTokenDetails: {
			textTokens: outputTokens - reasoningTokens,
			reasoningTokens,
		},
	};
}

/** One sequential model loop. The SDK can replace an accepted stream before
 * OpenAI's final usage chunk. Hold a failure receipt until the SDK either
 * starts another attempt (price it separately) or ends this step (use it
 * once in place of the SDK receipt, including when the latter is absent).
 * A durable step disables retries and takes its own receipt into the ledger. */
export function modelAttemptUsage(
	model: LanguageModel,
	record?: (usage: LanguageModelUsage) => void | Promise<void>,
) {
	let pending: LanguageModelUsage | undefined;
	// A paired tool error can advance the SDK loop even after a terminal
	// provider error. No step in this loop may start another paid attempt.
	let invalid: InvalidModelUsageError | undefined;
	function observe(event: unknown) {
		try {
			pending ??= failureUsage(event);
		} catch (error) {
			if (!(error instanceof InvalidModelUsageError)) throw error;
			invalid = error;
		}
	}
	function takeFailure() {
		const receipt = pending;
		pending = undefined;
		return receipt;
	}
	async function settleFailure() {
		const receipt = takeFailure();
		if (receipt) await record?.(receipt);
	}
	if (typeof model === "string" || model.provider !== "openai.responses")
		return { model, takeFailure, settleFailure };
	const observed = wrapLanguageModel({
		model,
		middleware: {
			specificationVersion: "v4",
			async wrapStream({ model: provider, params }) {
				if (invalid) throw invalid;
				await settleFailure();
				params.abortSignal?.throwIfAborted();
				let result: Awaited<ReturnType<typeof provider.doStream>>;
				try {
					// OpenAI's normalized error omits the receipt until stream flush.
					// Request decoded events inside this middleware only.
					result = await provider.doStream({
						...params,
						includeRawChunks: true,
					});
				} catch (error) {
					// The same event during OpenAI's opening read rejects doStream.
					if (APICallError.isInstance(error)) observe(error.data);
					throw invalid ?? error;
				}
				type Part =
					typeof result.stream extends ReadableStream<infer T> ? T : never;
				return {
					...result,
					stream: result.stream.pipeThrough(
						new TransformStream<Part, Part>({
							transform(part, controller) {
								if (part.type === "raw") {
									observe(part.rawValue);
									if (invalid) {
										// Report one terminal error before the SDK sees a
										// retryable provider event. An error chunk lets the UI
										// close any tool input and seal the partial step.
										controller.enqueue({ type: "error", error: invalid });
										controller.terminate();
									}
									return;
								}
								controller.enqueue(part);
							},
						}),
					),
				};
			},
		},
	});
	return { model: observed, takeFailure, settleFailure };
}
