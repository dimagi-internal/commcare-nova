/**
 * The gate over a file read by position gives the verdict it gives the same
 * bytes in memory: `validateSniffedMediaBody` against
 * `validateSniffedMediaBytes`, over every committed fixture (accepted and
 * refused alike), each read through `blockBytes` in blocks far smaller than
 * the structures the readers walk, so every read that crosses a block, every
 * block evicted and read again, and every read past the end is exercised.
 *
 * Then the reason the path exists: a video past its kind's cap, which the
 * in-memory gate refuses for its size, is judged from a few blocks of it.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ASSET_SIZE_CAPS_BYTES } from "@/lib/domain/multimedia";
import { BodyReadError, blockBytes, bufferBytes } from "../randomAccess";
import {
	type MediaBody,
	validateSniffedMediaBody,
	validateSniffedMediaBytes,
} from "../validate";

const FIXTURES = join(import.meta.dirname, "fixtures");

/** `bytes` read by ranges in blocks of `block`, counting what the ranges asked for. */
function rangedBody(
	bytes: Buffer,
	block: number,
): { readonly body: MediaBody; readonly asked: { bytes: number } } {
	const asked = { bytes: 0 };
	const memory = bufferBytes(bytes);
	const body: MediaBody = {
		source: blockBytes({
			size: bytes.byteLength,
			blockBytes: block,
			blocksKept: 3,
			async range(start, length) {
				asked.bytes += length;
				expect(start + length).toBeLessThanOrEqual(bytes.byteLength);
				/* A copy: nothing the readers hold aliases the file. */
				return (await memory.read(start, length)).slice();
			},
		}),
		withWhole: (use) => use(bytes),
		parseTimeoutMs: 10_000,
	};
	return { body, asked };
}

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

describe("the gate over a file read by position", () => {
	const files = readdirSync(FIXTURES).sort();

	it.each(files)("judges %s as it judges the bytes in memory", async (name) => {
		const bytes = readFileSync(join(FIXTURES, name));
		const inMemory = await validateSniffedMediaBytes(bytes);
		for (const block of [7, 61, 4096]) {
			const { body } = rangedBody(bytes, block);
			expect(
				await validateSniffedMediaBody({ body, contentHash: sha256(bytes) }),
			).toEqual(inMemory);
		}
	});

	it("refuses MP3 in an M4A audio track even when its sample entry is mp4a", async () => {
		const bytes = readFileSync(join(FIXTURES, "tone.m4a"));
		// Change only the audio decoder's object type in this fixture's esds
		// box. The sample entry and brand still look like an AAC recording.
		const esds = bytes.indexOf("esds");
		expect(esds).toBeGreaterThan(0);
		const objectType = esds + 21;
		expect(bytes.readUInt16BE(objectType)).toBe(0x4015);
		bytes[objectType] = 0x6b; // MPEG-1 audio, stream type 5

		const inMemory = await validateSniffedMediaBytes(bytes);
		expect(inMemory).toMatchObject({
			ok: false,
			sniffedMime: "audio/mp4",
			reason: "codec-not-accepted",
			message: expect.stringContaining("MPEG-1 layer 3"),
		});
		const { body } = rangedBody(bytes, 61);
		expect(
			await validateSniffedMediaBody({ body, contentHash: sha256(bytes) }),
		).toEqual(inMemory);
	});

	it("judges a file of one byte and of none as it judges them in memory", async () => {
		for (const bytes of [Buffer.alloc(0), Buffer.from([0x89])]) {
			const { body } = rangedBody(bytes, 7);
			expect(
				await validateSniffedMediaBody({ body, contentHash: sha256(bytes) }),
			).toEqual(await validateSniffedMediaBytes(bytes));
		}
	});

	it("holds a video past its kind's cap, read from a few blocks of it", async () => {
		const video = readFileSync(join(FIXTURES, "pattern-h264-main-aac.mp4"));
		/* A `free` box after the movie takes the file past the video cap. */
		const padding = ASSET_SIZE_CAPS_BYTES.video + 1;
		const free = Buffer.alloc(8 + padding);
		free.writeUInt32BE(8 + padding, 0);
		free.write("free", 4, "latin1");
		const large = Buffer.concat([video, free]);

		const inMemory = await validateSniffedMediaBytes(large);
		expect(inMemory).toMatchObject({
			ok: false,
			reason: "size-cap-exceeded",
		});

		const { body, asked } = rangedBody(large, 64 * 1024);
		const judged = await validateSniffedMediaBody({
			body,
			contentHash: sha256(large),
		});
		const small = await validateSniffedMediaBytes(video);
		if (!small.ok) throw new Error("the fixture is not a video the gate holds");
		expect(judged).toEqual({
			ok: true,
			validated: {
				...small.validated,
				contentHash: sha256(large),
				sizeBytes: large.byteLength,
			},
		});
		/* The free box is never read: what the ranges asked for is a few blocks. */
		expect(asked.bytes).toBeLessThan(1024 * 1024);
	});

	/** Fail selected storage ranges while allowing the other reads to succeed. */
	function failingBody(
		bytes: Buffer,
		fails: (start: number, end: number) => boolean,
		failure = new Error("The bucket answered 503 after its retries."),
	): MediaBody {
		const memory = bufferBytes(bytes);
		const source = blockBytes({
			size: bytes.byteLength,
			blockBytes: 61,
			blocksKept: 3,
			async range(start, length) {
				if (fails(start, start + length)) throw failure;
				return (await memory.read(start, length)).slice();
			},
		});
		return {
			source,
			/* As a staged body holds a picture whole: one read of all of it. */
			withWhole: async (use) =>
				use(Buffer.from(await source.read(0, bytes.byteLength))),
			parseTimeoutMs: 10_000,
		};
	}

	it("throws a failed read of a picture held whole as the store's, never as the picture's", async () => {
		const picture = readFileSync(join(FIXTURES, "pattern.png"));
		let holdWhole = false;
		const body = failingBody(picture, () => holdWhole);
		await expect(
			validateSniffedMediaBody({
				body: {
					...body,
					withWhole: (use) => {
						holdWhole = true;
						return body.withWhole(use);
					},
				},
				contentHash: sha256(picture),
			}),
		).rejects.toBeInstanceOf(BodyReadError);
	});

	it("throws a failed read in a sound's container parse as the store's, never as the sound's", async () => {
		const sound = readFileSync(join(FIXTURES, "tone.mp3"));
		/* The sniff reads the file's head; the parse reads on past it. */
		await expect(
			validateSniffedMediaBody({
				body: failingBody(sound, (_start, end) => end > 4400),
				contentHash: sha256(sound),
			}),
		).rejects.toBeInstanceOf(BodyReadError);
	});

	it("keeps the storage error when the M4A parser treats a failed movie header peek as a warning", async () => {
		const bytes = readFileSync(join(FIXTURES, "tone.m4a"));
		const contentHash = sha256(bytes);
		const { body } = rangedBody(bytes, 61);
		await expect(
			validateSniffedMediaBody({ body, contentHash }),
		).resolves.toMatchObject({
			ok: true,
			validated: { mediaFormat: "m4a" },
		});

		// Only the block containing the moov header fails. The initial sniff
		// and the parser's separate trailer probe must both succeed.
		const movie = bytes.indexOf("moov") - 4;
		expect(movie).toBeGreaterThan(0);
		const failure = new BodyReadError("The movie header range failed.");
		await expect(
			validateSniffedMediaBody({
				body: failingBody(
					bytes,
					(start, end) => start <= movie && movie < end,
					failure,
				),
				contentHash,
			}),
		).rejects.toBe(failure);
	});

	it("stops a timed-out container read before it asks for another block", async () => {
		const bytes = readFileSync(join(FIXTURES, "tone.mp3"));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let tailRequests = 0;
		// The sniff reads the head. The parser checks the trailer in one
		// peek that spans several blocks. Hold its first network request.
		const source = blockBytes({
			size: bytes.length,
			blockBytes: 61,
			blocksKept: 8,
			async range(start, length) {
				if (start > 4400) {
					tailRequests++;
					started.resolve();
					await release.promise;
				}
				return bytes.subarray(start, start + length);
			},
		});
		let pendingRead: Promise<Uint8Array> | undefined;
		const body: MediaBody = {
			source: {
				size: bytes.length,
				read(at, length, signal) {
					const read = source.read(at, length, signal);
					if (at > 4400) pendingRead = read;
					return read;
				},
			},
			withWhole: (use) => use(bytes),
			parseTimeoutMs: 1000,
		};
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const verdict = validateSniffedMediaBody({
			body,
			contentHash: sha256(bytes),
		});
		try {
			await Promise.race([started.promise, verdict]);
			if (!pendingRead)
				throw new Error("The fixture did not reach the trailer");
			await vi.advanceTimersByTimeAsync(body.parseTimeoutMs);
			const result = await verdict;
			release.resolve();
			await expect(pendingRead).rejects.toMatchObject({ name: "AbortError" });
			expect(tailRequests).toBe(1);
			expect(result).toMatchObject({
				ok: false,
				reason: "media-parse-failed",
				message: expect.stringContaining("took longer"),
			});
		} finally {
			release.resolve();
			vi.useRealTimers();
			await verdict;
		}
	});

	it("refuses a picture larger than the body holds whole, by its size", async () => {
		const picture = readFileSync(join(FIXTURES, "pattern.png"));
		const { body } = rangedBody(picture, 61);
		const judged = await validateSniffedMediaBody({
			body: { ...body, withWhole: async () => null },
			contentHash: sha256(picture),
		});
		expect(judged).toMatchObject({
			ok: false,
			reason: "size-cap-exceeded",
			sniffedMime: "image/png",
		});
	});
});
