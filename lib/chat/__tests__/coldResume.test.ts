import {
	type ChatInit,
	createUIMessageStream,
	createUIMessageStreamResponse,
	type UIMessage,
	type UIMessageChunk,
} from "ai";
import { expect, it } from "vitest";
import { messageMetadataSchema } from "../attachmentRefs";
import { createInputRoundContinuation } from "../inputRoundContinuation";
import { NovaChat } from "../novaChat";
import {
	NovaChatTransport,
	ReplayStreamChangedError,
} from "../novaChatTransport";

function response(...chunks: UIMessageChunk[]) {
	return createUIMessageStreamResponse({
		headers: { "x-workflow-run-id": "stream" },
		stream: createUIMessageStream({
			execute({ writer }) {
				for (const chunk of chunks) writer.write(chunk);
				writer.write({ type: "finish" });
			},
		}),
	});
}

function coldChat(
	messages: UIMessage[],
	fetch: typeof globalThis.fetch,
	callbacks: Pick<ChatInit<UIMessage>, "onData" | "onFinish"> = {},
	barrier?: readonly UIMessage[],
): NovaChat<UIMessage> {
	const chat: NovaChat<UIMessage> = new NovaChat<UIMessage>({
		id: "thread",
		messages,
		messageMetadataSchema,
		transport: new NovaChatTransport(
			{ fetch, hydratedStreamId: "stream" },
			() => chat.messages,
			barrier,
		),
		...callbacks,
	});
	return chat;
}

function text(text: string): UIMessageChunk[] {
	return [
		{ type: "text-start", id: "text" },
		{ type: "text-delta", id: "text", delta: text },
		{ type: "text-end", id: "text" },
	];
}

const saved: UIMessage = {
	id: "assistant",
	role: "assistant",
	metadata: { model: "architect" },
	parts: [
		{ type: "step-start" },
		{
			type: "reasoning",
			id: "reason",
			text: "Checking the workflow",
			state: "done",
			providerMetadata: { openai: { itemId: "reason" } },
		},
		{
			type: "tool-askQuestions",
			toolCallId: "team",
			state: "output-available",
			input: { header: "Team", questions: [{ question: "Who?", options: [] }] },
			output: { "0": "Nurses" },
		},
		{ type: "step-start" },
		{ type: "text", text: "Saved step", state: "done" },
	],
};

it.each(["before", "after"] as const)(
	"resumes a legacy retry saved %s cleanup and still shows the answer and notice",
	async (when) => {
		const interrupted: UIMessage = {
			id: "assistant",
			role: "assistant",
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "Checking", state: "done" },
				{ type: "reasoning", id: "r", text: "Looking", state: "done" },
				{
					type: "tool-getLanguages",
					toolCallId: "partial",
					state: "output-error",
					input: undefined,
					errorText: "Interrupted",
				},
			],
		};
		const pending: UIMessage = {
			...interrupted,
			parts: [
				{ type: "step-start" },
				{ type: "text", text: "Checking", state: "streaming" },
				{ type: "reasoning", id: "r", text: "Looking", state: "streaming" },
				{
					type: "tool-getLanguages",
					toolCallId: "partial",
					state: "input-streaming",
					input: undefined,
				},
			],
		};
		const chat = coldChat(
			[when === "before" ? pending : interrupted],
			async () =>
				response(
					{ type: "data-seed-steps", data: { steps: 0 }, transient: true },
					{ type: "start", messageId: interrupted.id },
					{ type: "start-step" },
					{ type: "text-start", id: "text" },
					{ type: "text-delta", id: "text", delta: "Checking" },
					{ type: "reasoning-start", id: "r" },
					{ type: "reasoning-delta", id: "r", delta: "Looking" },
					{
						type: "tool-input-start",
						toolName: "getLanguages",
						toolCallId: "partial",
					},
					// Older logs included the provider's step boundary before retry cleanup.
					{ type: "finish-step" },
					{ type: "text-end", id: "text" },
					{ type: "reasoning-end", id: "r" },
					{
						type: "tool-output-error",
						toolCallId: "partial",
						errorText: "Interrupted",
					},
					{ type: "finish-step" },
					{ type: "start-step" },
					...text("The retry worked."),
					{ type: "finish-step" },
					...text("Work is pending."),
				),
		);
		try {
			await chat.resumeStream();
			expect(chat.error).toBeUndefined();
			expect(chat.messages).toEqual([
				{
					...interrupted,
					parts: [
						...interrupted.parts,
						{ type: "step-start" },
						{ type: "text", text: "The retry worked.", state: "done" },
						{ type: "text", text: "Work is pending.", state: "done" },
					],
				},
			]);
		} finally {
			await chat.stop();
		}
	},
);

it("keeps the saved question and its text when replay stops inside that step", async () => {
	const paused: UIMessage = {
		id: "assistant",
		role: "assistant",
		parts: [
			{ type: "step-start" },
			{ type: "text", text: "One last detail", state: "done" },
			{
				type: "tool-askQuestions",
				toolCallId: "team",
				state: "input-available",
				input: {
					header: "Team",
					questions: [{ question: "Who?", options: [] }],
				},
			},
		],
	};
	const partial: UIMessageChunk[] = [
		{ type: "data-seed-steps", data: { steps: 0 }, transient: true },
		{ type: "start", messageId: paused.id },
		{ type: "start-step" },
		...text("One last detail"),
		{ type: "tool-input-start", toolName: "askQuestions", toolCallId: "team" },
		{ type: "data-check", data: {}, transient: true },
	];
	let requests = 0;
	const seen: UIMessage[][] = [];
	const chat = coldChat(
		[paused],
		async () => {
			if (++requests > 1) return new Response("Unavailable", { status: 503 });
			return new Response(
				partial.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""),
				{
					headers: {
						"content-type": "text/event-stream",
						"x-workflow-run-id": "stream",
					},
				},
			);
		},
		{
			onData({ type }) {
				if (type === "data-check") seen.push(chat.messages);
			},
		},
	);
	try {
		await chat.resumeStream();
		expect(requests).toBe(2);
		expect(chat.error?.message).toContain("503");
		expect(seen).toEqual([[paused]]);
		expect(chat.messages).toEqual([paused]);
	} finally {
		await chat.stop();
	}
});

it.each(["idle", "replacement", "cursor"] as const)(
	"requires a fresh transcript before applying a different cold stream (%s)",
	async (kind) => {
		const urls: string[] = [];
		const events: string[] = [];
		let cancelled = false;
		const chat = coldChat(
			[saved],
			async (url) => {
				urls.push(String(url));
				if (kind === "cursor" && urls.length === 1) {
					return new Response(
						'data: {"type":"data-check","transient":true,"data":{}}\n\n',
						{
							headers: {
								"content-type": "text/event-stream",
								"x-workflow-run-id": "stream",
							},
						},
					);
				}
				const headers = new Headers({ "content-type": "text/event-stream" });
				if (kind !== "idle") headers.set("x-workflow-run-id", "later");
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									'data: {"type":"finish"}\n\ndata: [DONE]\n\n',
								),
							);
						},
						cancel() {
							cancelled = true;
						},
					}),
					{ headers },
				);
			},
			{
				onData({ type }) {
					events.push(type);
				},
			},
		);
		try {
			await chat.resumeStream();
			expect(chat.error).toBeInstanceOf(ReplayStreamChangedError);
			expect(chat.error).toMatchObject({
				reason: kind === "idle" ? "idle" : "stream-changed",
			});
			expect(chat.messages).toEqual([saved]);
			expect(cancelled).toBe(true);
			expect(events).toEqual(kind === "cursor" ? ["data-check"] : []);
			expect(
				urls.map((url) => new URL(url, "https://nova.test").search),
			).toEqual(
				kind === "cursor"
					? ["?startIndex=0", "?startIndex=1"]
					: ["?startIndex=0"],
			);
		} finally {
			await chat.stop();
		}
	},
);

it("recovers a later broken POST by its own stream after a cold replay", async () => {
	const requests: string[] = [];
	const chat = coldChat([saved], async (url, init) => {
		requests.push(String(url));
		if (init?.method === "POST") {
			return new Response('data: {"type":"start","messageId":"reply"}\n\n', {
				headers: {
					"content-type": "text/event-stream",
					"x-workflow-run-id": "later",
				},
			});
		}
		if (requests.length === 1) return response();
		const result = response(...text("Continued"));
		result.headers.set("x-workflow-run-id", "later");
		return result;
	});
	try {
		await chat.resumeStream();
		expect(chat.error).toBeUndefined();
		await chat.sendMessage({ text: "Next" });
		expect(chat.error).toBeUndefined();
		expect(requests).toHaveLength(3);
		expect(requests.at(-1)).toMatch(/\/later\/stream\?startIndex=1$/);
		expect(chat.messages.at(-1)).toMatchObject({
			id: "reply",
			parts: [{ type: "text", text: "Continued" }],
		});
	} finally {
		await chat.stop();
	}
});

it("leaves a pending part from an earlier step of the same hydrated stream in the prefix", async () => {
	const original: UIMessage = {
		id: "assistant",
		role: "assistant",
		parts: [
			{ type: "step-start" },
			{
				type: "tool-askQuestions",
				toolCallId: "earlier",
				state: "input-available",
				input: {},
			},
		],
	};
	const chat = coldChat([original], async () =>
		response(
			{ type: "data-seed-steps", data: { steps: 1 }, transient: true },
			{ type: "start", messageId: original.id },
			{ type: "start-step" },
			...text("Continuing"),
			{ type: "finish-step" },
		),
	);
	try {
		await chat.resumeStream();
		expect(chat.error).toBeUndefined();
		expect(chat.messages[0].parts).toEqual([
			...original.parts,
			{ type: "step-start" },
			{ type: "text", text: "Continuing", state: "done" },
		]);
	} finally {
		await chat.stop();
	}
});

it("uses only completed steps to resume a second time after an interrupted step", async () => {
	const local: UIMessage = {
		...saved,
		parts: [
			...saved.parts,
			{ type: "step-start" },
			{ type: "text", text: "Part", state: "streaming" },
		],
	};
	const previous: UIMessage = {
		id: "previous",
		role: "assistant",
		parts: [{ type: "text", text: "An earlier complete reply" }],
	};
	const chat = coldChat(
		[previous, local],
		async () =>
			response(
				{ type: "data-seed-steps", data: { steps: 1 }, transient: true },
				{ type: "start", messageId: saved.id },
				{ type: "start-step" },
				...text("Saved step"),
				{ type: "finish-step" },
				{ type: "start-step" },
				...text("Part two"),
				{
					type: "tool-input-available",
					toolName: "askQuestions",
					toolCallId: "followup",
					input: {},
				},
				{ type: "finish-step" },
			),
		{},
		[{ ...previous, parts: [] }, saved],
	);
	try {
		await chat.resumeStream();
		expect(chat.error).toBeUndefined();
		expect(chat.messages).toEqual([
			previous,
			{
				...saved,
				parts: [
					...saved.parts,
					{ type: "step-start" },
					{ type: "text", text: "Part two", state: "done" },
					{
						type: "tool-askQuestions",
						toolCallId: "followup",
						input: {},
						state: "input-available",
					},
				],
			},
		]);
	} finally {
		await chat.stop();
	}
});

it("keeps prior answers and saved steps in the replay and an immediate answer POST before any refresh", async () => {
	const snapshots: UIMessage[][] = [];
	const finished: UIMessage[] = [];
	const posts: UIMessage[][] = [];
	const methods: string[] = [];
	const input = {
		header: "Location",
		questions: [{ question: "Where?", options: [] }],
	};
	const chat = coldChat(
		[saved],
		async (_url, init) => {
			methods.push(init?.method ?? "GET");
			if (init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)).messages);
				return response(
					{ type: "start", messageId: saved.id },
					...text("After answer"),
				);
			}
			return response(
				{ type: "data-seed-steps", data: { steps: 1 }, transient: true },
				{
					type: "start",
					messageId: saved.id,
					messageMetadata: { contextVersion: "current" },
				},
				{ type: "start-step" },
				...text("Saved step"),
				{ type: "finish-step" },
				{ type: "data-progress", data: { phase: "old" }, transient: true },
				{ type: "start-step" },
				...text("New step"),
				{ type: "data-progress", data: { phase: "new" }, transient: true },
				{
					type: "tool-input-available",
					toolName: "askQuestions",
					toolCallId: "where",
					input,
				},
				{ type: "finish-step" },
			);
		},
		{
			onData(part) {
				if (part.type === "data-progress") snapshots.push(chat.messages);
			},
			onFinish({ message }) {
				finished.push(message);
			},
		},
	);
	try {
		await chat.resumeStream();
		expect(chat.status).toBe("ready");
		expect(methods).toEqual(["GET"]);
		const initial = {
			...saved,
			metadata: { model: "architect", contextVersion: "current" },
		};
		const updated = {
			...initial,
			parts: [
				...saved.parts,
				{ type: "step-start" },
				{ type: "text", text: "New step", state: "done" },
			],
		};
		expect(snapshots).toEqual([[initial], [updated]]);
		const question = { type: "tool-askQuestions", toolCallId: "where", input };
		const pending = {
			...updated,
			parts: [...updated.parts, { ...question, state: "input-available" }],
		};
		expect(chat.messages).toEqual([pending]);
		expect(finished).toEqual([pending]);

		const output = { "0": "Clinics" };
		const continuation = createInputRoundContinuation({
			runId: "run",
			holderNonce: "private",
			inputRound: {
				id: "where-round",
				assistantMessageId: saved.id,
				kind: "questions",
				toolCallIds: ["where"],
				state: "pending",
				acceptedStreamId: null,
			},
		});
		const answered = continuation.answerQuestion(
			chat.messages,
			"where",
			output,
		);
		if (!answered) throw new Error("Missing replayed question");
		chat.messages = answered;
		expect(continuation.claimAutomatic(answered)).toBe(true);
		await chat.sendMessage();
		expect(chat.status).toBe("ready");
		expect(methods).toEqual(["GET", "POST"]);
		const parts = [
			...updated.parts,
			{ ...question, state: "output-available", output },
		];
		expect(posts).toEqual([[{ ...updated, parts }]]);
		expect(chat.messages).toEqual([
			{
				...updated,
				parts: [
					...parts,
					{ type: "text", text: "After answer", state: "done" },
				],
			},
		]);
	} finally {
		await chat.stop();
	}
});

it.each(["assistant", "newer"])(
	"replays %s by id and keeps the last notice despite retained user text",
	async (messageId) => {
		const retained: UIMessage = {
			id: "later",
			role: "user",
			parts: [{ type: "text", text: "Local note" }],
		};
		const chat = coldChat([saved, retained], async () =>
			response(
				{
					type: "data-seed-steps",
					data: { steps: messageId === saved.id ? 1 : 0 },
					transient: true,
				},
				{ type: "start", messageId },
				{ type: "start-step" },
				...text("Saved step"),
				{ type: "finish-step" },
				// Edit turns can append their limit notice outside the final SDK step.
				...text("Turn limit reached"),
			),
		);
		try {
			await chat.resumeStream();
			expect(chat.status).toBe("ready");
			const notice = {
				type: "text",
				text: "Turn limit reached",
				state: "done",
			};
			expect(chat.messages).toEqual(
				messageId === saved.id
					? [{ ...saved, parts: [...saved.parts, notice] }, retained]
					: [
							saved,
							retained,
							{
								id: messageId,
								role: "assistant",
								parts: [
									{ type: "step-start" },
									{ type: "text", text: "Saved step", state: "done" },
									notice,
								],
							},
						],
			);
		} finally {
			await chat.stop();
		}
	},
);

it("stops during replay without publishing a late suffix or carrying its prefix into another request", async () => {
	let stopping: Promise<void> | undefined;
	const chat = coldChat(
		[saved],
		async (_url, init) =>
			init?.method === "POST"
				? response({ type: "start", messageId: saved.id }, ...text("Continued"))
				: response(
						{ type: "data-seed-steps", data: { steps: 2 }, transient: true },
						{ type: "start", messageId: saved.id },
						{ type: "data-stop", data: {}, transient: true },
						...text("Late"),
					),
		{
			onData({ type }) {
				if (type === "data-stop") stopping = chat.stop();
			},
		},
	);
	try {
		await chat.resumeStream();
		await stopping;
		expect(stopping).toBeDefined();
		expect(chat.messages).toEqual([saved]);
		await chat.sendMessage();
		expect(chat.status).toBe("ready");
		expect(chat.messages).toEqual([
			{
				...saved,
				parts: [
					...saved.parts,
					{ type: "text", text: "Continued", state: "done" },
				],
			},
		]);
	} finally {
		await stopping;
		await chat.stop();
	}
});
