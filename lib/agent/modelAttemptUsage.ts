import {
	APICallError,
	type LanguageModel,
	type LanguageModelUsage,
	wrapLanguageModel,
} from "ai";
import { z } from "zod";

const count = z.int().nonnegative();
const failedResponse = z.object({
	response: z.object({
		usage: z.object({
			input_tokens: count,
			output_tokens: count,
			input_tokens_details: z
				.object({
					cached_tokens: count.nullish(),
					cache_write_tokens: count.nullish(),
				})
				.nullish(),
			output_tokens_details: z
				.object({ reasoning_tokens: count.nullish() })
				.nullish(),
		}),
	}),
});

/** Only retain counters. In particular, a failed Responses event can contain
 * the original input and generated content as well as the error itself. */
function failureUsage(event: unknown): LanguageModelUsage | undefined {
	if (
		typeof event !== "object" ||
		event === null ||
		!("type" in event) ||
		event.type !== "response.failed"
	)
		return;
	const parsed = failedResponse.safeParse(event);
	if (!parsed.success) return;
	const usage = parsed.data.response.usage;
	const inputTokens = usage.input_tokens;
	const outputTokens = usage.output_tokens;
	const cacheReadTokens = usage.input_tokens_details?.cached_tokens ?? 0;
	const cacheWriteTokens =
		usage.input_tokens_details?.cache_write_tokens ?? undefined;
	const reasoningTokens = usage.output_tokens_details?.reasoning_tokens ?? 0;
	const noCacheTokens = inputTokens - cacheReadTokens - (cacheWriteTokens ?? 0);
	if (noCacheTokens < 0 || reasoningTokens > outputTokens) return;
	return {
		inputTokens,
		outputTokens,
		totalTokens: inputTokens + outputTokens,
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
					if (APICallError.isInstance(error))
						pending = failureUsage(error.data);
					throw error;
				}
				type Part =
					typeof result.stream extends ReadableStream<infer T> ? T : never;
				return {
					...result,
					stream: result.stream.pipeThrough(
						new TransformStream<Part, Part>({
							transform(part, controller) {
								if (part.type === "raw") {
									pending ??= failureUsage(part.rawValue);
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
