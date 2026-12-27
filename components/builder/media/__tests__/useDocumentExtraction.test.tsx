// @vitest-environment happy-dom
import { renderHook, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { EXTRACTOR_VERSION } from "@/lib/domain/multimedia";
import { useDocumentExtraction } from "../useDocumentExtraction";

test("effect replay leaves one live preparation for a newly uploaded Library file", async () => {
	const extract = {
		status: "ready",
		version: EXTRACTOR_VERSION,
		truncated: false,
		charCount: 15,
	};
	const requests = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(
			async () =>
				new Response(`${JSON.stringify({ type: "done", extract })}\n`),
		);
	const prepared = vi.fn();
	const view = renderHook(
		() => useDocumentExtraction({ id: "fresh", kind: "text" }, prepared),
		{ reactStrictMode: true },
	);
	try {
		await waitFor(() => expect(view.result.current.status).toBe("ready"));
		expect(requests).toHaveBeenCalledTimes(1);
		const [url, options] = requests.mock.calls[0];
		expect(url).toBe("/api/media/fresh/extract");
		expect(options?.method).toBe("POST");
		expect(options?.signal?.aborted).toBe(false);
		expect(prepared.mock.calls).toEqual([[extract]]);
	} finally {
		view.unmount();
		requests.mockRestore();
	}
});
