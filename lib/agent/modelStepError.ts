import {
	APICallError,
	type LanguageModelUsage,
	RetryError,
	StreamProviderError,
} from "ai";

export class AgentModelStepError extends Error {
	constructor(
		cause: unknown,
		readonly usage: LanguageModelUsage | undefined,
	) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = cause instanceof Error ? cause.name : "AgentModelStepError";
	}
}

/** A durable step wraps the SDK failure for accounting. When the SDK made
 * several requests, the final attempt determines classification and logging. */
export function modelFailureCause(error: unknown): unknown {
	const cause = error instanceof AgentModelStepError ? error.cause : error;
	return RetryError.isInstance(cause) ? (cause.lastError ?? cause) : cause;
}

/** Provider metadata is operational evidence, never prompt or response content. */
export function modelFailureDiagnostics(error: unknown): {
	providerStatus?: number;
	providerRequestId?: string;
} {
	const cause = modelFailureCause(error);
	if (!APICallError.isInstance(cause) && !StreamProviderError.isInstance(cause))
		return {};
	const requestId = APICallError.isInstance(cause)
		? cause.responseHeaders?.["x-request-id"]
		: undefined;
	return {
		...(cause.statusCode !== undefined && { providerStatus: cause.statusCode }),
		...(requestId &&
			/^[a-zA-Z0-9_-]{1,200}$/.test(requestId) && {
				providerRequestId: requestId,
			}),
	};
}
