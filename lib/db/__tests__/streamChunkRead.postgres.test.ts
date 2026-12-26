import { expect, it } from "vitest";
import { __setAppDbForTests } from "../pg";
import { readStreamChunksFrom, streamChunkTail } from "../streamChunks";
import { setupAppStateTestDb } from "./appStateTestDb";

const h = setupAppStateTestDb("stream_chunk_read_", { authSchema: "migrated" });

it("reads every cursor position and an empty terminal marker with one database statement", async () => {
	const target = {
		kind: "app",
		appId: await h.seedApp({ id: "app" }),
	} as const;
	await h
		.db()
		.insertInto("chat_stream_chunks")
		.values([
			{
				stream_id: "stream",
				app_id: "app",
				run_id: "run",
				first_index: 0,
				chunks: JSON.stringify(["a", "b", "c"]),
				terminal: false,
			},
			{
				stream_id: "stream",
				app_id: "app",
				run_id: "run",
				first_index: 3,
				chunks: JSON.stringify(["d"]),
				terminal: false,
			},
			{
				stream_id: "stream",
				app_id: "app",
				run_id: "run",
				first_index: 4,
				chunks: "[]",
				terminal: true,
			},
		])
		.execute();
	const other = { kind: "app", appId: "other" } as const;
	expect(await readStreamChunksFrom(other, "stream", 0)).toEqual({
		chunks: [],
		endIndex: 0,
		terminal: false,
	});
	expect(await streamChunkTail(other, "stream")).toBeNull();
	let statements = 0;
	__setAppDbForTests(
		h.db().withPlugin({
			transformQuery(args) {
				return args.node;
			},
			async transformResult(args) {
				statements++;
				return args.result;
			},
		}),
	);
	for (const [cursor, chunks, endIndex] of [
		[0, ["a", "b", "c", "d"], 4],
		[2, ["c", "d"], 4],
		[3, ["d"], 4],
		[4, [], 4],
		[7, [], 7],
	] as const) {
		statements = 0;
		expect(await readStreamChunksFrom(target, "stream", cursor)).toEqual({
			chunks,
			endIndex,
			terminal: true,
		});
		expect(statements).toBe(1);
	}
	statements = 0;
	expect(await readStreamChunksFrom(target, "missing", 2)).toEqual({
		chunks: [],
		endIndex: 2,
		terminal: false,
	});
	expect(statements).toBe(1);
});
