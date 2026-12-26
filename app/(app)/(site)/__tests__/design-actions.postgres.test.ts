import { revalidatePath } from "next/cache";
import { expect, it, vi } from "vitest";
import { getSession } from "@/lib/auth-utils";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { resolveGenerationTargetScope } from "@/lib/db/generationTargetScope";
import { discardDesign } from "../design-actions";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-utils", () => ({ getSession: vi.fn() }));
const h = setupAppStateTestDb("discard_design_", { authSchema: "migrated" });

it("allows an authorized owner to retry discard without reopening the abandoned conversation", async () => {
	const project = "project";
	const designSessionId = await h.seedDesignSession({
		project_id: project,
		owner_user_id: "owner",
	});
	const signIn = (id: string) =>
		vi.mocked(getSession).mockResolvedValue({ user: { id } } as never);
	signIn("owner");
	expect(await discardDesign(designSessionId)).toEqual({ success: true });
	expect(await discardDesign(designSessionId)).toEqual({ success: true });
	await expect(
		resolveGenerationTargetScope(
			{ kind: "design-session", designSessionId },
			"owner",
			"view",
		),
	).rejects.toMatchObject({ reason: "not_found" });
	await h.seedProjectMember("peer", project, "editor");
	signIn("peer");
	const denied = { success: false, error: "This design is no longer here." };
	expect(await discardDesign(designSessionId)).toEqual(denied);
	await h.seedProjectMember("owner", project, "viewer");
	signIn("owner");
	expect(await discardDesign(designSessionId)).toEqual(denied);
	expect(revalidatePath).toHaveBeenCalledTimes(2);
	expect(revalidatePath).toHaveBeenCalledWith("/");
});
