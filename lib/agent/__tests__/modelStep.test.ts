import { expect, it } from "vitest";
import { MODEL_ROLES } from "@/lib/models";
import { classifyError } from "../errorClassifier";
import { productionModelStep } from "../modelStep";
import { modelFailureDiagnostics } from "../modelStepError";
import {
	endFailedResponse,
	respondWithObject,
	withAcceptedStreamFailure,
	withResponsesPeer,
} from "./responsesPeer";

it.each([false, true])(
	"requires a provider completion signal (interrupted: %s)",
	async (interrupted) => {
		await withResponsesPeer(
			(_request, response) =>
				respondWithObject(response, "The app is ready.", { interrupted }),
			async (provider) => {
				const step = productionModelStep(
					provider(MODEL_ROLES.architect.modelId),
					"medium",
					"local-test",
				);
				const result = step({
					system: "Design the app.",
					messages: [{ role: "user", content: "Build a survey." }],
					tools: {},
					signal: new AbortController().signal,
				});
				if (interrupted)
					await expect(result).rejects.toThrow(
						"ended before completion (interrupted)",
					);
				else
					await expect(result).resolves.toMatchObject({
						text: "The app is ready.",
						finishReason: "stop",
						usage: { inputTokens: 11, outputTokens: 7 },
					});
			},
		);
	},
);

it.each([401, 429, 503])(
	"classifies the actual wrapped HTTP %s provider failure",
	async (status) => {
		await withResponsesPeer(
			(_request, response) => {
				response
					.writeHead(status, {
						"content-type": "application/json",
						"x-request-id": "request-123",
					})
					.end(
						JSON.stringify({
							error: {
								message: "Sorry, something went wrong.",
								type: "server_error",
							},
						}),
					);
			},
			async (provider) => {
				const step = productionModelStep(
					provider(MODEL_ROLES.architect.modelId),
					"medium",
					"local-test",
				);
				let failure: unknown;
				try {
					await step({
						system: "Design the app.",
						messages: [{ role: "user", content: "Build a survey." }],
						tools: {},
						signal: new AbortController().signal,
					});
				} catch (error) {
					failure = error;
				}
				expect(failure).toBeInstanceOf(Error);
				expect(modelFailureDiagnostics(failure)).toEqual({
					providerStatus: status,
					providerRequestId: "request-123",
				});
				expect(classifyError(failure).type).toBe(
					status === 401
						? "api_auth"
						: status === 429
							? "api_rate_limit"
							: "api_server",
				);
			},
		);
	},
);

it("reports an accepted stream failure without repeating a durable step", async () => {
	let retries = 0;
	await withAcceptedStreamFailure(
		MODEL_ROLES.architect.modelId,
		(response) => {
			retries++;
			respondWithObject(response, "Unexpected second attempt.");
		},
		async (model) => {
			const step = productionModelStep(model, "medium", "local-test");
			const failure = await step({
				system: "Design the app.",
				messages: [{ role: "user", content: "Build a survey." }],
				tools: {},
				signal: new AbortController().signal,
			}).then(
				() => {
					throw new Error("A failed response completed the step");
				},
				(error: unknown) => error,
			);
			expect(modelFailureDiagnostics(failure)).toEqual({ providerStatus: 503 });
			expect(failure).toMatchObject({
				usage: { inputTokens: 8, outputTokens: 2 },
			});
			expect(classifyError(failure)).toMatchObject({
				type: "api_overloaded",
				raw: "Please try again.",
			});
		},
	);
	expect(retries).toBe(0);
});

it("keeps the receipt when the provider rejects a durable step while opening its stream", async () => {
	let requests = 0;
	await withResponsesPeer(
		(request, response) => {
			request.resume();
			requests++;
			response.writeHead(200, { "content-type": "text/event-stream" });
			endFailedResponse(response);
		},
		async (provider) => {
			const step = productionModelStep(
				provider(MODEL_ROLES.translator.modelId),
				"medium",
				"local-test",
			);
			await expect(
				step({
					system: "Translate the form.",
					messages: [{ role: "user", content: "Visit" }],
					tools: {},
					signal: new AbortController().signal,
				}),
			).rejects.toMatchObject({
				cause: { name: "AI_APICallError", statusCode: 503 },
				usage: {
					inputTokens: 8,
					outputTokens: 2,
					inputTokenDetails: { cacheReadTokens: 3, cacheWriteTokens: 1 },
				},
			});
		},
	);
	expect(requests).toBe(1);
});
