import { AppAccessError } from "./appAccess";
import { resolveGenerationTargetScope } from "./generationTargetScope";
import type { GenerationTarget } from "./generationTargets";

/** Transcript hydration spans several reads, including best-effort checks of
 * stream liveness. Authorize before loading and verify again before returning.
 * A design can bind its app mid-read, but a Project move invalidates the read
 * even when the caller belongs to both Projects. */
export async function readAuthorizedConversation<T>(
	target: GenerationTarget,
	userId: string,
	read: () => Promise<T>,
) {
	const initial = await resolveGenerationTargetScope(target, userId, "view");
	const value = await read();
	const scope = await resolveGenerationTargetScope(target, userId, "view");
	if (scope.projectId !== initial.projectId)
		throw new AppAccessError("not_found");
	return { value, scope };
}
