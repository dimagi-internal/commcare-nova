/** Project-authorized media resources with synchronous scope retirement. */

"use client";

import {
	type ComponentPropsWithoutRef,
	type RefObject,
	useLayoutEffect,
	useRef,
} from "react";
import { useReconcilerContext } from "@/lib/collab/context";
import { type IconRef, isBuiltinIconRef } from "@/lib/domain/builtinIcons";
import type { MediaAssetId } from "@/lib/domain/multimedia";
import { useAccessPhase, useProjectScopeEpoch } from "@/lib/session/hooks";
import { mediaSrc } from "./mediaClient";

type ProjectResourceElement =
	| HTMLImageElement
	| HTMLMediaElement
	| HTMLIFrameElement;

/** Remove an authorized resource in the synchronous Project-reset stack. React
 * will subsequently unmount it while access is unresolved, but waiting for a
 * render would leave decoded source pixels or active playback alive between the
 * boundary and the commit. */
export function retireProjectMedia(
	element: ProjectResourceElement | null,
): void {
	if (!element) return;
	if (element instanceof HTMLMediaElement) {
		element.pause();
		element.removeAttribute("src");
		/* `load()` drops the selected media resource and current video frame in
		 * addition to stopping playback. Native HTMLMediaElement.load is sync. */
		element.load();
		return;
	}
	element.removeAttribute("src");
}

function useProjectResource<T extends ProjectResourceElement>(
	assetId: IconRef,
): {
	ref: RefObject<T | null>;
	scopeKey: string;
	src: string | undefined;
} {
	const resourceUrl = useProjectMediaUrl(assetId);
	const reconciler = useReconcilerContext();
	const ref = useRef<T>(null);

	useLayoutEffect(() => {
		// Keep the mounted node itself: an earlier reset subscriber may make React
		// clear the ref before this callback runs. Cleanup also retires a resource
		// when a dialog closes or its keyed element is replaced.
		const element = ref.current;
		// Activity reconnects the same native node when the worker returns to
		// a menu. Its cleanup removed src, but React still sees unchanged props.
		if (
			element &&
			resourceUrl.src &&
			!element.hasAttribute("src") &&
			reconciler?.isProjectScopeCurrent(resourceUrl.scopeEpoch) !== false
		)
			element.setAttribute("src", resourceUrl.src);
		const unsubscribe = reconciler?.subscribeProjectScopeReset(() => {
			retireProjectMedia(element);
		});
		return () => {
			unsubscribe?.();
			retireProjectMedia(element);
		};
	}, [reconciler, resourceUrl.scopeEpoch, resourceUrl.src]);

	return { ref, scopeKey: resourceUrl.scopeKey, src: resourceUrl.src };
}

/** Authorized URL for non-embedded uses such as a download link. Resource
 * elements should use the wrappers below so they also get synchronous teardown. */
export function useProjectMediaUrl(assetId: IconRef): {
	scopeEpoch: number;
	scopeKey: string;
	src: string | undefined;
} {
	const phase = useAccessPhase();
	const scopeEpoch = useProjectScopeEpoch();
	const baseSrc = mediaSrc(assetId);
	/* Built-ins are public app bytes rather than Project-owned uploads. They still
	 * unmount with the access boundary, but do not need an authorization cache
	 * key. Uploaded bytes get a new URL for every Project generation so a fresh
	 * authorized mount cannot reuse a decoded response from the source scope. */
	const src =
		phase !== "authorized"
			? undefined
			: isBuiltinIconRef(assetId)
				? baseSrc
				: `${baseSrc}?scope=${scopeEpoch}`;
	return { scopeEpoch, scopeKey: `${scopeEpoch}:${assetId}`, src };
}

type ProjectMediaImageProps = Omit<
	ComponentPropsWithoutRef<"img">,
	"src" | "alt"
> & {
	assetId: IconRef;
	alt: string;
};

export function ProjectMediaImage({
	assetId,
	alt,
	...props
}: ProjectMediaImageProps) {
	const resource = useProjectResource<HTMLImageElement>(assetId);
	if (!resource.src) return null;
	return (
		// biome-ignore lint/performance/noImgElement: session-authed Project proxy; next/image cannot carry cookie authorization
		<img
			key={resource.scopeKey}
			ref={resource.ref}
			src={resource.src}
			alt={alt}
			{...props}
		/>
	);
}

type ProjectMediaAudioProps = Omit<ComponentPropsWithoutRef<"audio">, "src"> & {
	assetId: MediaAssetId;
};

export function ProjectMediaAudio({
	assetId,
	...props
}: ProjectMediaAudioProps) {
	const resource = useProjectResource<HTMLAudioElement>(assetId);
	if (!resource.src) return null;
	return (
		<audio
			key={resource.scopeKey}
			ref={resource.ref}
			src={resource.src}
			{...props}
		/>
	);
}

type ProjectMediaVideoProps = Omit<ComponentPropsWithoutRef<"video">, "src"> & {
	assetId: MediaAssetId;
};

export function ProjectMediaVideo({
	assetId,
	...props
}: ProjectMediaVideoProps) {
	const resource = useProjectResource<HTMLVideoElement>(assetId);
	if (!resource.src) return null;
	return (
		<video
			key={resource.scopeKey}
			ref={resource.ref}
			src={resource.src}
			{...props}
		/>
	);
}

type ProjectMediaFrameProps = Omit<
	ComponentPropsWithoutRef<"iframe">,
	"src"
> & { assetId: MediaAssetId };

export function ProjectMediaFrame({
	assetId,
	...props
}: ProjectMediaFrameProps) {
	const resource = useProjectResource<HTMLIFrameElement>(assetId);
	if (!resource.src) return null;
	return (
		<iframe
			key={resource.scopeKey}
			ref={resource.ref}
			src={resource.src}
			{...props}
		/>
	);
}
