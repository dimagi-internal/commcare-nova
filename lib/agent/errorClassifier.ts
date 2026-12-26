/**
 * Error classifier — inspects errors from the AI SDK / API calls and returns
 * a structured classification with a human-readable message safe for display.
 */

import { APICallError, StreamProviderError } from "ai";
import { ThreadAttachmentUnavailableError } from "@/lib/chat/attachmentErrors";
import {
	AppProjectChangedError,
	CommitReauthError,
	RunHolderLostError,
} from "@/lib/db/commitGuard";
import { modelFailureCause } from "./modelStepError";

// ── Types ──────────────────────────────────────────────────────────────

export type ErrorType =
	| "api_auth"
	| "api_rate_limit"
	| "api_overloaded"
	| "api_timeout"
	| "api_server"
	| "model_error"
	| "stream_broken"
	| "out_of_credits"
	| "generation_in_progress"
	| "run_released"
	| "access_revoked"
	| "app_changed"
	| "prompt_flagged"
	| "attachment_unavailable"
	| "internal";

export interface ClassifiedError {
	type: ErrorType;
	message: string; // human-readable, safe for display
	recoverable: boolean;
	/** Internal retry advice, separate from whether the run is continuing. */
	providerRetryable?: boolean;
	raw?: string; // original error message for logging
}

// ── User-facing messages ───────────────────────────────────────────────

export const MESSAGES: Record<ErrorType, string> = {
	api_auth: "Your API key is invalid or expired. Check Settings.",
	api_rate_limit:
		"Nova is rate limited right now. Wait a moment and try again.",
	api_overloaded: "Nova is overloaded right now. Try again shortly.",
	api_timeout: "The request timed out. Please try again.",
	api_server: "Nova ran into a server error. Please try again.",
	model_error: "Nova returned an unexpected response. Please try again.",
	stream_broken: "The connection was interrupted. Please try again.",
	out_of_credits:
		"You're out of credits for this month. They refresh on the 1st.",
	generation_in_progress:
		"You already have a build in progress. Please wait for it to finish before starting another.",
	run_released:
		"This run waited for your answer longer than its window allows, so it was released and its hold was refunded. Send your answer again to continue.",
	access_revoked:
		"You no longer have permission to edit this app, so Nova stopped. No further changes were applied.",
	app_changed:
		"This app moved to another Project while Nova was working. Nova stopped before applying the pending change. Reload to continue.",
	prompt_flagged:
		"The model provider flagged this request as a possible usage-policy violation and stopped before finishing. That happens to ordinary content now and then. Try again, or reword the request, to continue.",
	attachment_unavailable:
		"A conversation file is unavailable. You can choose it again from this Project.",
	internal: "Something went wrong during generation.",
};

// ── Classifier ─────────────────────────────────────────────────────────

/** An error before the provider hands off the stream is an APICallError.
 * Later error events carry the same signals on StreamProviderError. Inspect
 * only the classification fields and keep request and response bodies out
 * of the diagnostic message. */
function classifyProviderError(
	error: APICallError | StreamProviderError,
): ClassifiedError {
	const status = error.statusCode;
	const hasCode = (code: string) =>
		StreamProviderError.isInstance(error)
			? error.code === code || error.type === code
			: error.responseBody?.includes(`"${code}"`) === true;
	const details = APICallError.isInstance(error)
		? (error.responseBody ?? error.message)
		: error.message;
	const quotaExceeded = hasCode("insufficient_quota");
	let type: ErrorType;
	if (hasCode(PROMPT_FLAGGED_CODE) || isPromptFlaggedText(details)) {
		type = "prompt_flagged";
	} else if (status === 401 || status === 403) {
		type = "api_auth";
	} else if (
		status === 429 ||
		quotaExceeded ||
		hasCode("rate_limit_exceeded")
	) {
		type = "api_rate_limit";
	} else if (status === 408 || status === 504 || hasCode("timeout")) {
		type = "api_timeout";
	} else if (status === 400) {
		type = "model_error";
	} else if (
		hasCode("server_is_overloaded") ||
		hasCode("overloaded_error") ||
		details.toLowerCase().includes("overloaded")
	) {
		type = "api_overloaded";
	} else {
		type = "api_server";
	}
	return {
		type,
		message: MESSAGES[type],
		recoverable: false,
		providerRetryable: error.isRetryable && !quotaExceeded,
		raw: error.message,
	};
}

/**
 * OpenAI's `invalid_prompt` rejection is a moderation verdict on the whole
 * request (system prompt + transcript + tool results), not a malformed
 * request. It presents as a 400 `invalid_request_error` before streaming and
 * as a stream `error` event mid-stream, both carrying
 * `code: "invalid_prompt"` and the phrase "flagged as potentially violating
 * our usage policy". It fires on ordinary content and is not deterministic
 * across attempts, so it has its own bucket: retried like a transient fault,
 * and explained honestly when the retries run out, rather than reported as
 * a Nova-internal defect.
 */
const PROMPT_FLAGGED_CODE = "invalid_prompt";
const PROMPT_FLAGGED_PHRASE = "flagged as potentially violating";

function isPromptFlaggedText(text: string): boolean {
	return (
		text.includes(`"${PROMPT_FLAGGED_CODE}"`) ||
		text.toLowerCase().includes(PROMPT_FLAGGED_PHRASE)
	);
}

/** Keep codes and messages from untyped error records. Typed SDK errors
 * use the provider-specific path above and never serialize their payloads. */
function rawErrorText(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "object" && error !== null) {
		try {
			return JSON.stringify(error);
		} catch {
			// A self-referential object cannot serialize; the default rendering
			// still carries the classification through.
		}
	}
	return String(error);
}

export function classifyError(failure: unknown): ClassifiedError {
	const error = modelFailureCause(failure);
	if (APICallError.isInstance(error) || StreamProviderError.isInstance(error))
		return classifyProviderError(error);
	if (error instanceof ThreadAttachmentUnavailableError)
		return {
			type: "attachment_unavailable",
			message: error.message,
			recoverable: false,
		};
	const raw = rawErrorText(error);

	if (error instanceof RunHolderLostError) {
		return {
			type:
				error.outcome === "released"
					? "run_released"
					: "generation_in_progress",
			message:
				error.outcome === "released"
					? "This run no longer holds the app, so Nova stopped before applying any further changes. Refresh to continue from the latest state."
					: "A newer request took over this app, so Nova stopped before applying any further changes. Refresh to continue from the latest state.",
			recoverable: false,
			raw,
		};
	}

	if (error instanceof CommitReauthError) {
		return {
			type: "access_revoked",
			message: MESSAGES.access_revoked,
			recoverable: false,
			raw,
		};
	}

	if (error instanceof AppProjectChangedError) {
		return {
			type: "app_changed",
			message: MESSAGES.app_changed,
			recoverable: false,
			raw,
		};
	}

	// Network / fetch errors
	if (error instanceof TypeError && raw.includes("fetch")) {
		return {
			type: "stream_broken",
			message: MESSAGES.stream_broken,
			recoverable: false,
			raw,
		};
	}

	// Abort errors (timeout or client disconnect)
	if (error instanceof DOMException && error.name === "AbortError") {
		return {
			type: "api_timeout",
			message: MESSAGES.api_timeout,
			recoverable: false,
			raw,
		};
	}

	// Some integrations still forward plain error records or message strings.
	const lowerMsg = raw.toLowerCase();
	if (isPromptFlaggedText(raw)) {
		return {
			type: "prompt_flagged",
			message: MESSAGES.prompt_flagged,
			recoverable: false,
			raw,
		};
	}
	if (lowerMsg.includes("overloaded")) {
		return {
			type: "api_overloaded",
			message: MESSAGES.api_overloaded,
			recoverable: false,
			raw,
		};
	}
	if (lowerMsg.includes("rate limit") || lowerMsg.includes("rate_limit")) {
		return {
			type: "api_rate_limit",
			message: MESSAGES.api_rate_limit,
			recoverable: false,
			raw,
		};
	}
	if (lowerMsg.includes("timeout") || lowerMsg.includes("timed out")) {
		return {
			type: "api_timeout",
			message: MESSAGES.api_timeout,
			recoverable: false,
			raw,
		};
	}
	if (
		lowerMsg.includes("server_error") ||
		lowerMsg.includes("the server had an error") ||
		lowerMsg.includes("internal server error")
	) {
		return {
			type: "api_server",
			message: MESSAGES.api_server,
			recoverable: false,
			raw,
		};
	}

	return {
		type: "internal",
		message: MESSAGES.internal,
		recoverable: false,
		raw,
	};
}
