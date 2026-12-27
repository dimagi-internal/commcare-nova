import { APICallError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import { log } from "@/lib/logger";
import { classifyError } from "../errorClassifier";
import { shouldRetryTurn } from "../turnRetry";
import { makeTestContext } from "./fixtures";

describe("generation error evidence", () => {
	it("retains the original exception once while emitting only safe conversation data", () => {
		const { ctx, writer } = makeTestContext();
		const original = new Error("private SQL diagnostic", {
			cause: new Error("database origin"),
		});
		const classified = classifyError(original);
		ctx.emitError(classified, "extractDocument", { originalError: original });
		ctx.emitError(classified, "route:failure", { originalError: original });
		expect(log.error).toHaveBeenCalledExactlyOnceWith(
			expect.any(String),
			original,
			expect.objectContaining({
				appId: "test-app",
				runId: "run-1",
				raw: original.message,
			}),
		);
		expect(writer.write).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(writer.write.mock.calls)).not.toContain(
			original.message,
		);
	});
	it("keeps a quota refusal terminal and excludes provider payloads and malformed request IDs from diagnostics", () => {
		const { ctx, writer } = makeTestContext();
		const failure = new RetryError({
			message: "Request failed after retry",
			reason: "maxRetriesExceeded",
			errors: [
				new Error("Earlier attempt"),
				new APICallError({
					url: "https://api.openai.com/v1/responses",
					message: "Request declined",
					statusCode: 429,
					requestBodyValues: { prompt: "private request" },
					responseBody:
						'{"error":{"code":"insufficient_quota","message":"private response"}}',
					responseHeaders: { "x-request-id": "private value with spaces" },
				}),
			],
		});
		const classified = classifyError(failure);
		expect(shouldRetryTurn(classified, 0)).toBe(false);
		ctx.emitError(classified, "route:stream", { originalError: failure });
		expect(log.warn).toHaveBeenCalledWith(
			expect.stringContaining("api_rate_limit"),
			{
				appId: "test-app",
				runId: "run-1",
				raw: "Request declined",
				providerStatus: 429,
				context: "route:stream",
				recoverable: false,
			},
		);
		const wire = JSON.stringify(writer.write.mock.calls);
		expect(wire).toContain("api_rate_limit");
		expect(wire).not.toMatch(/private|Request declined|providerRetryable/);
	});

	it("retains a failed event writer's exception", () => {
		const { ctx, writer } = makeTestContext();
		const failure = new Error("writer failed");
		writer.write.mockImplementation(() => {
			throw failure;
		});
		ctx.emitError(
			{ type: "internal", message: "Could not finish.", recoverable: false },
			"test",
			{ reportedAtSource: true },
		);
		expect(log.error).toHaveBeenCalledWith(
			expect.any(String),
			failure,
			expect.any(Object),
		);
	});
});
