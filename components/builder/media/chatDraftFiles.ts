import { createContext } from "react";
import type { BuilderSessionStoreApi } from "@/lib/session/provider";
import type { ExtractMeta, MediaAssetView } from "./mediaClient";

/** Before the first prompt the site's account menu still lives outside
 * the builder. Only that shell and its active Project can see the composer. */
type SiteScope = { activeProjectId: string | null };
export const SiteDraftScope = createContext<SiteScope | null>(null);

type DraftFiles = {
	has(id: MediaAssetView["id"]): boolean;
	inAnswer(id: MediaAssetView["id"]): boolean;
	deleted(id: MediaAssetView["id"]): void;
	observed(asset: MediaAssetView): void;
	pending(id: string): MediaAssetView | undefined;
	repaired(id: string, extract: ExtractMeta): boolean;
};
const composers = new WeakMap<
	BuilderSessionStoreApi | SiteScope,
	{ session: BuilderSessionStoreApi; epoch: number; files: DraftFiles }
>();

export function registerDraftFiles(
	session: BuilderSessionStoreApi,
	epoch: number,
	site: SiteScope | null,
	files: DraftFiles,
) {
	const owner = { session, epoch, files };
	composers.set(session, owner);
	if (site && !session.getState().appId) composers.set(site, owner);
	return () => {
		if (composers.get(session) === owner) composers.delete(session);
		if (site && composers.get(site) === owner) composers.delete(site);
	};
}

export function chatDraftFiles(
	session: BuilderSessionStoreApi | null,
	epoch: number,
	site: SiteScope | null,
) {
	const key = session ?? site;
	const owner = key && composers.get(key);
	if (!owner) return;
	const current = owner.session.getState();
	if (
		!session &&
		(current.appId ||
			!current.projectId ||
			current.projectId !== site?.activeProjectId)
	)
		return;
	if (
		(!session || owner.epoch === epoch) &&
		current.scopeEpoch === owner.epoch &&
		current.accessPhase === "authorized" &&
		current.projectCanEdit
	)
		return owner.files;
}
