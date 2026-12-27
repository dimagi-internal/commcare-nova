"use client";

import {
	useCallback,
	useLayoutEffect,
	useMemo,
	useSyncExternalStore,
} from "react";
import { useReconcilerContext } from "@/lib/collab/context";
import type { AssetKind } from "@/lib/domain/multimedia";
import { useAccessPhase, useProjectScopeEpoch } from "@/lib/session/hooks";
import type { MediaAssetView } from "./mediaClient";
import { createMediaLibrary } from "./mediaLibrary";
import { createMediaUpload, type MediaUploadStatus } from "./mediaUpload";
import { useMediaAuthority } from "./useMediaAuthority";

export type { MediaUploadStatus } from "./mediaUpload";
export interface UseMediaUpload {
	upload: (file: File) => Promise<MediaAssetView | null>;
	status: MediaUploadStatus;
}

export function useMediaUpload(
	open: boolean,
	appId?: string,
	standaloneCanManageFiles?: boolean,
): UseMediaUpload {
	const { canManageFiles, mayManageFiles } = useMediaAuthority(
		standaloneCanManageFiles,
	);
	const reconciler = useReconcilerContext();
	// A permission change retires the transfer, but a blueprint-only lock does
	// not replace the model or abort an otherwise authorized Project upload.
	const model = useMemo(
		() =>
			createMediaUpload({
				appId,
				canWrite: () => canManageFiles && mayManageFiles(),
			}),
		[appId, canManageFiles, mayManageFiles],
	);
	const status = useSyncExternalStore(
		model.subscribe,
		model.getSnapshot,
		model.getSnapshot,
	);
	useLayoutEffect(() => {
		if (!open) return;
		const unsubscribe = reconciler?.subscribeProjectScopeReset(model.stop);
		model.start();
		return () => {
			unsubscribe?.();
			model.stop();
		};
	}, [model, reconciler, open]);
	return { upload: model.upload, status };
}

export interface UseMediaLibrary {
	assets: MediaAssetView[];
	isLoading: boolean;
	error: string | null;
	hasMore: boolean;
	loadMore: () => void;
	retry: () => void;
	addUploaded: (asset: MediaAssetView) => void;
	removeAsset: (assetId: string) => void;
	updateAsset: (assetId: string, patch: Partial<MediaAssetView>) => void;
}

/** Keep the last snapshot painted during exit, but retire its request on close.
 * A new visit starts at page one, even if the previous popup is still mounted. */
export function useMediaLibrary(
	{ open, visit }: { open: boolean; visit: number },
	kinds?: readonly AssetKind[],
	appId?: string,
	query?: string,
): UseMediaLibrary {
	const kindsKey = [...new Set(kinds)].sort().join(",");
	const normalizedQuery = query?.trim() || undefined;
	const scopeEpoch = useProjectScopeEpoch();
	const accessPhase = useAccessPhase();
	const reconciler = useReconcilerContext();
	// biome-ignore lint/correctness/useExhaustiveDependencies: each Project epoch and picker visit owns a new model even when the app and query are unchanged
	const model = useMemo(
		() =>
			createMediaLibrary({
				kinds: kindsKey ? (kindsKey.split(",") as AssetKind[]) : undefined,
				appId,
				query: normalizedQuery,
				authorized: accessPhase === "authorized",
			}),
		[kindsKey, appId, normalizedQuery, accessPhase, scopeEpoch, visit],
	);
	const state = useSyncExternalStore(
		model.subscribe,
		model.getSnapshot,
		model.getSnapshot,
	);
	useLayoutEffect(() => {
		if (!open) return;
		const unsubscribe = reconciler?.subscribeProjectScopeReset(model.stop);
		void model.start();
		return () => {
			unsubscribe?.();
			model.stop();
		};
	}, [model, reconciler, open]);
	const loadMore = useCallback(() => {
		void model.loadMore();
	}, [model]);
	const retry = useCallback(() => {
		void model.retry();
	}, [model]);
	return {
		...state,
		loadMore,
		retry,
		addUploaded: model.addUploaded,
		removeAsset: model.removeAsset,
		updateAsset: model.updateAsset,
	};
}
