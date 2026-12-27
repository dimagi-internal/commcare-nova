import {
	type AssetKind,
	EXTRACTOR_VERSION,
	isDocumentKind,
	type MediaExtractStatus,
} from "@/lib/domain/multimedia";
import {
	type ExtractMeta,
	failedExtraction,
	pollAssetExtraction,
	triggerAssetExtraction,
} from "./mediaClient";

export interface ExtractableAsset {
	id: string;
	kind: AssetKind;
	extract?: { status: MediaExtractStatus; version?: number };
}

/** A formerly ready extract needs preparing again after an extractor upgrade.
 * Failed preparation still waits for the person's explicit retry. */
export function initialExtractStatus(
	asset: ExtractableAsset,
): MediaExtractStatus | null {
	if (!isDocumentKind(asset.kind)) return null;
	const extract = asset.extract;
	if (
		extract?.status === "ready" &&
		extract.version !== undefined &&
		extract.version < EXTRACTOR_VERSION
	)
		return null;
	return extract?.status ?? null;
}

/** One asset's extraction observation. A build may own the request beyond the
 * observer's lifetime; otherwise stop() aborts it. Restarting an observation
 * never allows a retired request to publish into its successor. */
export function createDocumentExtraction({
	asset,
	enabled = true,
	mayExtract = () => true,
	signal,
	onExtracted,
	onProgress,
}: {
	asset: ExtractableAsset;
	enabled?: boolean;
	/** Live Project authority, rechecked before requests and late callbacks. */
	mayExtract?: () => boolean;
	signal?: AbortSignal;
	onExtracted?: (extract: ExtractMeta) => void;
	onProgress?: (deltaChars: number) => void;
}) {
	const isDocument = isDocumentKind(asset.kind);
	let status = initialExtractStatus(asset);
	let latestVersion = Math.max(EXTRACTOR_VERSION, asset.extract?.version ?? 0);
	let active = false;
	let requestId = 0;
	let polls = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let owned: AbortController | undefined;
	let pending: Promise<void> | undefined;
	const listeners = new Set<() => void>();
	const eligible = () =>
		active && enabled && mayExtract() && isDocument && !signal?.aborted;
	const setStatus = (next: MediaExtractStatus) => {
		if (status === next) return;
		status = next;
		for (const listener of listeners) listener();
	};
	function clearPoll() {
		clearTimeout(timer);
		timer = undefined;
	}
	function schedulePoll() {
		timer = setTimeout(() => {
			timer = undefined;
			polls += 1;
			void request("poll");
		}, 4000);
	}
	function complete(extract: ExtractMeta) {
		setStatus(extract.status);
		onExtracted?.(extract);
	}
	function request(operation: "prepare" | "poll"): Promise<void> {
		if (!eligible()) return Promise.resolve();
		if (pending) return pending;
		setStatus("extracting");
		const id = ++requestId;
		const requestSignal = signal ?? owned?.signal;
		const progress = (delta: number) => {
			// Build-owned progress survives removal of its chip. Local observers
			// and superseded requests stop producing progress immediately.
			if (
				id === requestId &&
				mayExtract() &&
				(active || (signal && !signal.aborted))
			)
				onProgress?.(delta);
		};
		const result =
			operation === "poll"
				? pollAssetExtraction(asset.id, requestSignal)
				: triggerAssetExtraction(asset.id, {
						signal: requestSignal,
						onProgress: progress,
					});
		pending = result
			.then((extract) => {
				if (id !== requestId || !eligible()) return;
				// An older server may answer after the Library or another poll
				// observed a newer version. Never make that older result sendable.
				// A preparation request can report another owner's job using
				// the handling server's version. Confirm it with a read.
				if (
					extract.version < latestVersion &&
					!(operation === "prepare" && extract.status === "extracting")
				) {
					complete(failedExtraction(latestVersion));
					return;
				}
				const advanced = extract.version > latestVersion;
				latestVersion = Math.max(latestVersion, extract.version);
				if (extract.status === "ready" || extract.status === "failed") {
					complete(extract);
				} else if (polls < 75) {
					schedulePoll();
					// Let the composer reject a delayed Library result from an older job.
					if (advanced) onExtracted?.(extract);
				} else {
					// A bounded observer must leave Reading when its five-minute budget
					// ends, so the user can retry or remove the staged document.
					complete(failedExtraction(latestVersion));
				}
			})
			.finally(() => {
				if (id === requestId) pending = undefined;
			});
		return pending;
	}
	function stop() {
		active = false;
		clearPoll();
		owned?.abort();
		owned = undefined;
		if (!signal) {
			requestId += 1;
			pending = undefined;
		}
		signal?.removeEventListener("abort", stop);
	}
	return {
		getSnapshot: () => status,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		start(): Promise<void> {
			if (active) return pending ?? Promise.resolve();
			active = true;
			if (!eligible()) return Promise.resolve();
			signal?.addEventListener("abort", stop, { once: true });
			if (!signal) owned = new AbortController();
			if (pending) return pending;
			if (status === "ready" || status === "failed") return Promise.resolve();
			if (status === "extracting") {
				schedulePoll();
				return Promise.resolve();
			}
			return request("prepare");
		},
		retry(): Promise<void> {
			if (!eligible()) return Promise.resolve();
			clearPoll();
			polls = 0;
			return request("prepare");
		},
		stop,
	};
}
