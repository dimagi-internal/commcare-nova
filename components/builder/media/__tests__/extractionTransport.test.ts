import { afterEach, expect, test, vi } from "vitest";
import { EXTRACTOR_VERSION } from "@/lib/domain/multimedia";
import {
	olderExtract,
	pollAssetExtraction,
	triggerAssetExtraction,
} from "../mediaClient";

afterEach(() => vi.restoreAllMocks());

const ready = {
	status: "ready",
	version: EXTRACTOR_VERSION,
	truncated: false,
	charCount: 12,
	title: "Santé",
};

test("decodes split UTF-8 frames, publishes progress, and cancels the body after the terminal frame", async () => {
	const text = `${JSON.stringify({ type: "progress", chars: 4 })}\n${JSON.stringify({ type: "progress", chars: 8 })}\n${JSON.stringify({ type: "done", extract: ready })}\n`;
	const bytes = new TextEncoder().encode(text);
	const cancelled = vi.fn();
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const body = new ReadableStream<Uint8Array>({
		start(value) {
			controller = value;
			for (const byte of bytes) value.enqueue(new Uint8Array([byte]));
		},
		cancel: cancelled,
	});
	vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
	const progress = vi.fn();
	try {
		expect(
			await triggerAssetExtraction("document", { onProgress: progress }),
		).toEqual(ready);
		expect(progress.mock.calls).toEqual([[4], [8]]);
		expect(cancelled).toHaveBeenCalledOnce();
	} finally {
		if (cancelled.mock.calls.length === 0) controller?.close();
	}
});

test.each([
	[200, "{not JSON}\n", triggerAssetExtraction],
	[403, "diagnostic body", triggerAssetExtraction],
	[404, "unavailable document", pollAssetExtraction],
	[503, "temporary outage", pollAssetExtraction],
])(
	"HTTP %s or invalid framing releases an unfinished response body",
	async (status, frame, read) => {
		const cancelled = vi.fn();
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
				value.enqueue(new TextEncoder().encode(frame));
			},
			cancel: cancelled,
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(body, { status }),
		);
		try {
			expect(await read("document")).toMatchObject({
				status: "failed",
				localFailure: true,
				charCount: 0,
				truncated: false,
			});
			expect(cancelled).toHaveBeenCalledOnce();
		} finally {
			if (cancelled.mock.calls.length === 0) controller?.close();
		}
	},
);

test.each([
	"",
	'{"type":"progress","chars":3}\n',
	'{"type":"done","extract":{"status":"ready"}',
	'{"type":"done","extract":{"status":"ready"}}\n',
])("an incomplete stream %j cannot become a ready result", async (body) => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
	expect(await triggerAssetExtraction("document")).toMatchObject({
		status: "failed",
	});
});

test("a failed attempt cannot claim the stored document failed", async () => {
	const failed = {
		status: "failed",
		version: EXTRACTOR_VERSION,
		truncated: false,
		charCount: 0,
	};
	vi.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			new Response(`${JSON.stringify({ type: "done", extract: failed })}\n`),
		)
		.mockResolvedValueOnce(Response.json(failed));
	expect(await triggerAssetExtraction("document")).toEqual({
		...failed,
		localFailure: true,
	});
	expect(await pollAssetExtraction("document")).toEqual(failed);
});

test.each(["failed", "ready"] as const)(
	"a late read yields only to a confirmed write when a retry reports %s",
	async (status) => {
		const read = Promise.withResolvers<Response>();
		const extract =
			status === "ready"
				? { ...ready, title: "Repaired" }
				: {
						status,
						version: EXTRACTOR_VERSION,
						truncated: false,
						charCount: 0,
					};
		vi.spyOn(globalThis, "fetch")
			.mockReturnValueOnce(read.promise)
			.mockResolvedValueOnce(
				new Response(`${JSON.stringify({ type: "done", extract })}\n`),
			);
		const pending = pollAssetExtraction("document");
		try {
			const result = await triggerAssetExtraction("document");
			read.resolve(Response.json(ready));
			const stored = await pending;
			expect(stored).toEqual(ready);
			expect(result.status).toBe(status);
			expect(olderExtract(stored, result)).toBe(status === "ready");
			expect(olderExtract(result, stored)).toBe(status === "failed");
		} finally {
			read.resolve(Response.json(ready));
			await pending;
		}
	},
);

test("a poll reads uncached metadata and retains a newer ready version", async () => {
	const signal = new AbortController().signal;
	const extract = {
		...ready,
		version: EXTRACTOR_VERSION + 1,
		truncated: true,
		summary: "Field notes",
	};
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(Response.json(extract));
	expect(await pollAssetExtraction("document", signal)).toEqual(extract);
	expect(fetcher).toHaveBeenCalledOnce();
	const [url, init] = fetcher.mock.calls[0];
	expect(url).toBe("/api/media/document/extract?meta=1");
	expect(init?.method ?? "GET").toBe("GET");
	expect(init?.cache).toBe("no-store");
	expect(init?.signal).toBe(signal);
});

test.each([
	{ status: null },
	{ status: "ready", title: "Missing counts and version" },
	{ ...ready, status: "unknown" },
	{ ...ready, version: EXTRACTOR_VERSION - 1 },
	{ ...ready, status: "extracting", version: EXTRACTOR_VERSION - 1 },
	{ ...ready, charCount: -1 },
	{ ...ready, truncated: "false" },
])(
	"a poll fails safely on unavailable or invalid metadata %j",
	async (body) => {
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json(body));
		expect(await pollAssetExtraction("document")).toEqual({
			status: "failed",
			localFailure: true,
			version: EXTRACTOR_VERSION,
			truncated: false,
			charCount: 0,
		});
		expect(fetcher).toHaveBeenCalledOnce();
	},
);
