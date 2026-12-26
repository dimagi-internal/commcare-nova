import { expect, it } from "vitest";
import { CHAT_REQUEST_MAX_BYTES } from "@/lib/apiError";
import { POST } from "../route";

it("stops reading a chat POST at the byte limit even without Content-Length", async () => {
	let pulls = 0;
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				pulls++;
				if (pulls === 1)
					controller.enqueue(new Uint8Array(CHAT_REQUEST_MAX_BYTES));
				else if (pulls === 2) controller.enqueue(new Uint8Array(1));
				else controller.close();
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	const response = await POST(
		new Request("http://localhost/api/chat", {
			method: "POST",
			body,
			duplex: "half",
		} as RequestInit),
	);
	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({ type: "invalid_request" });
	expect(cancelled).toBe(true);
	expect(pulls).toBe(2);
});

it.each(["null", "{"])(
	"rejects %s without attempting admission",
	async (body) => {
		const response = await POST(
			new Request("http://localhost/api/chat", { method: "POST", body }),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ type: "invalid_request" });
	},
);
