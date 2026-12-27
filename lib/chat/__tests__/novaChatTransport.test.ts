import { Chat } from "@ai-sdk/react";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { chatRequestIsRedrive } from "@/components/chat/chatLifecycle";
import { attachmentRefSchema, type NovaUIMessage } from "../attachmentRefs";
import { type InputRound, inputRoundSchema } from "../inputRound";
import { createInputRoundContinuation } from "../inputRoundContinuation";
import {
	InputRoundReconciliationError,
	NovaChatTransport,
} from "../novaChatTransport";
import {
	incomingSourceReferences,
	retrySourceMessages,
	SourceAdmissionRejectionError,
} from "../sourceAdmission";

const round: InputRound = {
	id: "question-round",
	kind: "questions",
	assistantMessageId: "assistant",
	toolCallIds: ["ask"],
	state: "pending",
	acceptedStreamId: null,
};
const messages: UIMessage[] = [
	{
		id: "assistant",
		role: "assistant",
		parts: [
			{
				type: "tool-askQuestions",
				toolCallId: "ask",
				state: "output-available",
				input: {
					header: "Team",
					questions: [{ question: "Who?", options: [] }],
				},
				output: { "0": "Nurses" },
			},
		],
	},
];

const sseHeaders = {
	"content-type": "text/event-stream",
	"x-vercel-ai-ui-message-stream": "v1",
	"x-workflow-run-id": "stream",
};
function sse(parts: unknown[]) {
	return new Response(
		parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("") +
			"data: [DONE]\n\n",
		{
			headers: sseHeaders,
		},
	);
}

describe("continuation through Nova's installed SDK transport", () => {
	it("does not recursively POST an answered card after a successful unframed reply", async () => {
		const continuation = createInputRoundContinuation({
			runId: "run",
			holderNonce: "private",
			inputRound: round,
		});
		const requests: unknown[] = [];
		const transport = new NovaChatTransport<UIMessage>(
			{
				fetch: async (_url, init) => {
					requests.push(JSON.parse(String(init?.body)));
					return sse([
						{ type: "start", messageId: "assistant" },
						{ type: "text-start", id: "reply" },
						{
							type: "text-delta",
							id: "reply",
							delta: "Please attach the reference.",
						},
						{ type: "text-end", id: "reply" },
						{ type: "finish" },
					]);
				},
				prepareSendMessagesRequest: ({ messages }) => ({
					body: { messages, ...continuation.requestIdentity },
				}),
			},
			() => chat.messages,
		);
		const chat: Chat<UIMessage> = new Chat({
			id: "thread",
			messages,
			transport,
		});
		try {
			// The card's synchronous claim precedes the SDK's asynchronous send.
			expect(continuation.claimAutomatic(chat.messages)).toBe(true);
			await chat.sendMessage();
			expect(chat.status).toBe("ready");
			expect(requests).toHaveLength(1);
			expect(requests[0]).toMatchObject({ inputRoundId: round.id });
			expect(chat.messages[0].parts).toContainEqual({
				type: "text",
				text: "Please attach the reference.",
				state: "done",
			});
		} finally {
			await chat.stop();
		}
	});

	it("consumes authority through transient data even when text has no step boundaries", async () => {
		const continuation = createInputRoundContinuation({
			runId: "run",
			holderNonce: "private",
			inputRound: round,
		});
		let calls = 0;
		const transport = new NovaChatTransport<UIMessage>(
			{
				fetch: async () => {
					calls++;
					return sse([
						{
							type: "data-input-round",
							data: {
								round: {
									...round,
									state: "consumed",
									acceptedStreamId: "stream",
								},
							},
							transient: true,
						},
						{ type: "start", messageId: "assistant" },
						{
							type: "data-input-round",
							data: {
								round: {
									...round,
									id: "message-round",
									kind: "message",
									toolCallIds: [],
								},
							},
							transient: true,
						},
						{ type: "finish" },
					]);
				},
			},
			() => chat.messages,
		);
		const chat: Chat<UIMessage> = new Chat({
			id: "thread",
			messages,
			transport,
			onData: (part) => {
				if (part.type === "data-input-round")
					continuation.adopt(
						inputRoundSchema.parse((part.data as { round: unknown }).round),
					);
			},
		});
		try {
			await chat.sendMessage();
			expect(calls).toBe(1);
			expect(continuation.awaitsTypedMessage).toBe(true);
			expect(continuation.acceptsAnswer("ask")).toBe(false);
		} finally {
			await chat.stop();
		}
	});

	it.each(["input_round_consumed", "input_round_stale"] as const)(
		"preserves typed %s reconciliation instead of a generic stream failure",
		async (code) => {
			const payload = {
				code,
				threadId: "thread",
				inputRound: { ...round, state: "consumed", acceptedStreamId: "winner" },
				activeStreamId: "winner",
			};
			const transport = new NovaChatTransport<UIMessage>(
				{ fetch: async () => Response.json(payload, { status: 409 }) },
				() => messages,
			);
			const chat = new Chat({ id: "thread", messages, transport });
			try {
				await chat.sendMessage();
				expect(chat.error).toBeInstanceOf(InputRoundReconciliationError);
				expect(
					(chat.error as InputRoundReconciliationError).reconciliation,
				).toEqual(payload);
			} finally {
				await chat.stop();
			}
		},
	);
});

it.each([
	[201, 2_000],
	[200, 2_001],
])(
	"refreshed file headers respect each request limit independently (%i and %i)",
	(titleLength, summaryLength) => {
		const assetId = testMediaAssetId("repaired-header");
		const original = {
			assetId,
			kind: "text" as const,
			filename: "clinic.txt",
			mimeType: "text/plain",
			title: "Previous title",
			summary: "Earlier",
		};
		const message: NovaUIMessage = {
			id: "first",
			role: "user",
			parts: [{ type: "text", text: "Review this document" }],
			metadata: { attachments: [original] },
		};
		const header = {
			title: "a".repeat(titleLength),
			summary: "b".repeat(summaryLength),
		};
		const messages = retrySourceMessages(
			[message, { ...message, id: "second" }],
			{
				code: "source_not_admitted",
				error: "Unavailable",
				references: [{ messageId: "second", assetId }],
			},
			new Map([[assetId, header]]),
		);
		expect(messages[0]).toEqual(message);
		const repaired = attachmentRefSchema.parse(
			messages[1].metadata?.attachments?.[0],
		);
		expect(repaired.assetId).toBe(assetId);
		expect(repaired.title).toBe(titleLength === 200 ? header.title : undefined);
		expect(repaired.summary).toBe(
			summaryLength === 2_000 ? header.summary : undefined,
		);
	},
);

it.each(["http", "stream", "resume"])(
	"retains %s rejected source refs until explicit removal and resends without altering historical files",
	async (delivery) => {
		const assetId = testMediaAssetId("rejected-source");
		const ref = {
			assetId,
			kind: "text" as const,
			filename: "workflow.md",
			mimeType: "text/markdown",
		};
		const old: NovaUIMessage = {
			id: "old",
			role: "user",
			parts: [{ type: "text", text: "Earlier request" }],
			metadata: { attachments: [ref] },
		};
		const latest: NovaUIMessage = {
			id: "new",
			role: "user",
			parts: [{ type: "text", text: "New request" }],
			metadata: { attachments: [ref] },
		};
		const references = incomingSourceReferences([old, latest], [old]).map(
			({ messageId, ref }) => ({ messageId, assetId: ref.assetId }),
		);
		const requests: { messages: NovaUIMessage[] }[] = [];
		const data: unknown[] = [];
		const chat: Chat<NovaUIMessage> = new Chat({
			id: "source-thread",
			messages: [old, latest],
			onData: (part) => {
				data.push(part);
			},
			transport: new NovaChatTransport(
				{
					fetch: async (_url, init) => {
						requests.push(
							init?.body ? JSON.parse(String(init.body)) : { messages: [] },
						);
						if (requests.length === 1) {
							const payload = {
								code: "source_not_admitted",
								error: "This file couldn't be read.",
								references,
							};
							if (delivery === "http")
								return Response.json(payload, { status: 409 });
							return sse([
								{
									type: "data-credit-refund",
									data: { amount: 10 },
									transient: true,
								},
								{
									type: "data-source-rejection",
									data: payload,
									transient: true,
								},
								{ type: "finish" },
							]);
						}
						return sse([
							{ type: "start", messageId: "reply" },
							{ type: "finish" },
						]);
					},
				},
				() => chat.messages,
			),
		});
		try {
			if (delivery === "resume") await chat.resumeStream();
			else await chat.sendMessage();
			if (delivery !== "http")
				expect(data).toContainEqual({
					type: "data-credit-refund",
					data: { amount: 10 },
					transient: true,
				});
			expect(chat.error).toBeInstanceOf(SourceAdmissionRejectionError);
			expect(chat.messages).toEqual([old, latest]);
			expect(requests).toHaveLength(1);
			if (!(chat.error instanceof SourceAdmissionRejectionError))
				throw new Error("Expected source refusal");
			chat.messages = retrySourceMessages(
				chat.messages,
				chat.error.rejection,
				"remove",
			);
			chat.clearError();
			await chat.sendMessage();
			expect(chat.status).toBe("ready");
			expect(requests).toHaveLength(2);
			expect(requests[1].messages[0]).toEqual(old);
			expect(requests[1].messages[1]).toEqual({
				...latest,
				metadata: { attachments: [] },
			});
		} finally {
			await chat.stop();
		}
	},
);

it("restores a saved question and its earlier steps on the same Chat after a cold replay", async () => {
	const continuation = createInputRoundContinuation({});
	const saved: UIMessage[] = [
		{
			id: "assistant",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "Saved context" },
				{ type: "step-start" },
				{
					type: "tool-askQuestions",
					toolCallId: "ask",
					state: "input-available",
					input: {
						header: "Team",
						questions: [{ question: "Who?", options: [] }],
					},
				},
			],
		},
	];
	const activation = continuation.activationId;
	const transport = new NovaChatTransport<UIMessage>(
		{
			fetch: async () =>
				sse([
					{ type: "data-seed-steps", data: { steps: 1 }, transient: true },
					{ type: "data-run-id", data: { runId: "live" }, transient: true },
					{
						type: "data-holder-nonce",
						data: { holderNonce: "private" },
						transient: true,
					},
					{ type: "start", messageId: "assistant" },
					{ type: "start-step" },
					{
						type: "tool-input-available",
						toolCallId: "ask",
						toolName: "askQuestions",
						input: {},
					},
					{ type: "finish-step" },
					{ type: "data-input-round", data: { round }, transient: true },
					{ type: "finish" },
				]),
		},
		() => chat.messages,
	);
	const chat: Chat<UIMessage> = new Chat<UIMessage>({
		id: "thread",
		messages: structuredClone(saved),
		transport,
		onData: ({ type, data }) => {
			const value = data as Record<string, unknown>;
			if (type === "data-run-id") continuation.beginRun(value.runId as string);
			if (type === "data-holder-nonce")
				continuation.receiveHolder(value.holderNonce as string);
			if (type === "data-input-round")
				continuation.adopt(inputRoundSchema.parse(value.round));
		},
	});
	try {
		continuation.markResuming();
		await chat.resumeStream();
		expect(chat.error).toBeUndefined();
		expect(continuation.takeResumeHeal(chat.status)).toBe(true);
		const restored = continuation.reconcileReplay(
			{
				run_id: "live",
				holder_nonce: "private",
				input_round: round,
				messages: saved,
			},
			chat.messages,
		);
		if (!restored) throw new Error("Expected the same invitation");
		chat.messages = restored;
		expect(chat.messages).toEqual(saved);
		expect(continuation.activationId).toBe(activation);
		const answered = continuation.answerQuestion(chat.messages, "ask", {
			"0": "Nurses",
		});
		if (!answered) throw new Error("Missing restored card");
		chat.messages = answered;
		expect(continuation.claimAutomatic(chat.messages)).toBe(true);
	} finally {
		await chat.stop();
	}
});

it("sends the last answer after renewal closes without reusing recovery flags", async () => {
	const checkpoint = { kind: "questions" as const, id: "c".repeat(64) };
	const continuation = createInputRoundContinuation({
		expiredBuildPause: checkpoint,
	});
	const requests: Record<string, unknown>[] = [];
	const receivedBodies: unknown[] = [];
	const heals: boolean[] = [];
	const release = Promise.withResolvers<void>();
	const transport = new NovaChatTransport<UIMessage>(
		{
			fetch: async (_url, init) => {
				requests.push(JSON.parse(String(init?.body)));
				if (requests.length > 1) return sse([{ type: "finish" }]);
				const frames = [
					{ type: "data-run-id", data: { runId: "renewed" }, transient: true },
					{
						type: "data-holder-nonce",
						data: { holderNonce: "private" },
						transient: true,
					},
					{ type: "data-input-round", data: { round }, transient: true },
				];
				const encode = (text: string) => new TextEncoder().encode(text);
				return new Response(
					new ReadableStream<Uint8Array>({
						async start(controller) {
							controller.enqueue(
								encode(
									frames
										.map((part) => `data: ${JSON.stringify(part)}\n\n`)
										.join(""),
								),
							);
							await release.promise;
							controller.enqueue(
								encode('data: {"type":"finish"}\n\ndata: [DONE]\n\n'),
							);
							controller.close();
						},
					}),
					{ headers: sseHeaders },
				);
			},
			prepareSendMessagesRequest: ({ messages, trigger, body }) => {
				receivedBodies.push(body);
				const redrive = chatRequestIsRedrive(trigger, body, continuation);
				continuation.markSubmitted(redrive);
				return {
					body: {
						messages,
						...continuation.requestIdentity,
						...(redrive ? { redrive: true } : {}),
					},
				};
			},
		},
		() => chat.messages,
	);
	const chat: Chat<UIMessage> = new Chat<UIMessage>({
		id: "thread",
		messages: [
			{
				id: "assistant",
				role: "assistant",
				parts: [
					{
						type: "tool-askQuestions",
						toolCallId: "ask",
						state: "input-available",
						input: {
							header: "Team",
							questions: [{ question: "Who?", options: [] }],
						},
					},
				],
			},
		],
		transport,
		onFinish: () => {
			heals.push(continuation.takeResumeHeal(chat.status));
		},
		onData: ({ type, data }) => {
			const value = data as Record<string, unknown>;
			if (type === "data-run-id") continuation.beginRun(value.runId as string);
			if (type === "data-holder-nonce")
				continuation.receiveHolder(value.holderNonce as string);
			if (type === "data-input-round")
				continuation.adopt(inputRoundSchema.parse(value.round));
		},
	});
	const send = chat.sendMessage(undefined, { body: { redrive: true } });
	try {
		try {
			await expect.poll(() => continuation.actionableRound?.id).toBe(round.id);
			expect(chat.status).not.toBe("ready");
			expect(requests).toHaveLength(1);
		} finally {
			release.resolve();
			await send;
		}
		expect(chat.status).toBe("ready");
		expect(requests).toHaveLength(1);
		const readBeforeAnswer = continuation.guardTranscriptRead();
		expect(
			chatRequestIsRedrive("submit-message", { redrive: true }, continuation),
		).toBe(false);
		const answered = continuation.answerQuestion(chat.messages, "ask", {
			"0": "Nurses",
		});
		if (!answered) throw new Error("Missing renewed card");
		chat.messages = answered;
		expect(continuation.claimAutomatic(answered)).toBe(true);
		await chat.sendMessage();
		expect(readBeforeAnswer()).toBe(false);
		expect(chat.error).toBeUndefined();
	} finally {
		await chat.stop();
	}
	expect(heals).toEqual([false, false]);
	expect(requests).toHaveLength(2);
	expect(receivedBodies[1]).toBeUndefined();
	expect(requests[0]).toMatchObject({
		expiredBuildPauseId: checkpoint.id,
		redrive: true,
	});
	expect(requests[1]).toEqual({
		runId: "renewed",
		holderNonce: "private",
		inputRoundId: round.id,
		messages,
	});
});
