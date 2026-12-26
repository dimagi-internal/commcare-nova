import "server-only";

import { type ConversionImpact, withProjectContext } from "@/lib/case-store";
import { AppAccessError } from "@/lib/db/appAccess";
import { AppUnavailableError } from "@/lib/db/commitGuard";
import type { ConversionImpactFn } from "./workspace/types";

/** An edit tool can return samples of saved data. Bind it to the actor and
 * Project that opened the workspace, including after a build creates its app. */
export async function readToolConversionImpact(
	{
		appId,
		projectId,
		actorUserId,
	}: {
		appId: string | null;
		projectId: string;
		actorUserId: string;
	},
	input: Parameters<ConversionImpactFn>[0],
): Promise<ConversionImpact> {
	if (appId === null)
		return { totalWithValue: 0, uncastable: 0, alreadyHeld: 0, samples: [] };
	const store = await withProjectContext(projectId, actorUserId, actorUserId);
	try {
		return await store.conversionImpact({ ...input, appId }, "edit");
	} catch (error) {
		if (error instanceof AppAccessError) throw new AppUnavailableError();
		throw error;
	}
}
