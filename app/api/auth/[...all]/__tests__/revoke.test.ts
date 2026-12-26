import { expect, it, vi } from "vitest";
import { OAUTH_REVOKE_MAX_BYTES } from "@/lib/apiError";
import { getAuth } from "@/lib/auth";
import { POST } from "../route";

vi.mock("@/lib/auth", () => ({ getAuth: vi.fn() }));

it.each([
	["declared", OAUTH_REVOKE_MAX_BYTES + 1],
	["missing length", undefined],
	["understated length", 1],
] as const)(
	"refuses a one-byte revocation overflow before dispatch (%s)",
	async (_label, declared) => {
		const cancel = vi.fn();
		const chunks = [new Uint8Array(OAUTH_REVOKE_MAX_BYTES), new Uint8Array(1)];
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					const chunk = chunks.shift();
					if (chunk) controller.enqueue(chunk);
					else controller.close();
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		const request = new Request(
			"http://localhost:3000/api/auth/oauth2/revoke",
			{
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					...(declared === undefined
						? {}
						: { "content-length": String(declared) }),
				},
				body,
				duplex: "half",
			} as RequestInit,
		);
		try {
			const response = await POST(request);
			expect(await response.json()).toEqual({ error: "invalid_request" });
			expect(response.status).toBe(413);
			expect(getAuth).not.toHaveBeenCalled();
			expect(cancel).toHaveBeenCalledOnce();
			expect(chunks).toHaveLength(
				declared && declared > OAUTH_REVOKE_MAX_BYTES ? 2 : 0,
			);
		} finally {
			if (!request.bodyUsed) await request.body?.cancel();
		}
	},
);
