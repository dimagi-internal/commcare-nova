import type { MediaAssetExtract } from "@/lib/db/types";

/** A claim lives for the extraction route's deadline. A process that never
 * recorded a result must not block the next explicit attempt indefinitely. */
export const EXTRACTING_STALE_MS = 300_000;

/** Both the Library and the read-only status check present an expired
 * claim as retryable. A read never changes the row or starts another job. */
export function publicExtractMetadata(extract: MediaAssetExtract) {
	const expired =
		extract.status === "extracting" &&
		Date.now() - extract.extractedAt >= EXTRACTING_STALE_MS;
	return {
		status: expired ? ("failed" as const) : extract.status,
		version: extract.version,
		truncated: extract.truncated,
		charCount: extract.charCount,
		...(extract.status === "ready" && {
			title: extract.title?.trim() ? extract.title : undefined,
			summary: extract.summary?.trim() ? extract.summary : undefined,
		}),
	};
}
