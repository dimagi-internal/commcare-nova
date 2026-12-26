import { expect, it, vi } from "vitest";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { loadApp, restoreApp, softDeleteApp } from "@/lib/db/apps";
import { PUT } from "../route";

vi.mock("@/lib/auth-utils", () => ({
	requireSession: async () => ({ user: { id: "editor" } }),
}));

const h = setupAppStateTestDb("autosave_lifecycle_", {
	authSchema: "migrated",
});

it("refuses saves and replays that reach the writer after deletion and preserves the last live save", async () => {
	const id = await h.seedApp({ owner: "owner", project_id: "project" });
	await h.seedProjectMember("editor", "project", "editor");
	const params = { params: Promise.resolve({ id }) };
	const url = `http://localhost/api/apps/${id}`;
	const batch = (name: string) =>
		JSON.stringify({
			batchId: crypto.randomUUID(),
			mutations: [{ kind: "setAppName", name }],
		});
	const live = batch("Saved before deletion");
	const saved = await PUT(
		new Request(url, { method: "PUT", body: live }),
		params,
	);
	expect(saved.status).toBe(200);
	expect(await saved.json()).toEqual({ ok: true, seq: 1 });
	const before = await loadApp(id);
	expect(before?.blueprint.appName).toBe("Saved before deletion");
	const history = () =>
		h
			.db()
			.selectFrom("app_changes")
			.selectAll()
			.where("app_id", "=", id)
			.orderBy("seq")
			.execute();
	const accepted = await history();
	expect(accepted).toHaveLength(1);

	for (const content of [batch("Too late"), live]) {
		// With no read-ahead the first pull runs after the route's edit
		// check. Commit deletion before delivering the valid save to PUT.
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					await softDeleteApp(id, "owner");
					controller.enqueue(new TextEncoder().encode(content));
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const init = { method: "PUT", body, duplex: "half" as const };
		const request = new Request(url, init);
		const refused = await PUT(request, params);
		expect(request.bodyUsed).toBe(true);
		expect(refused.status).toBe(404);
		expect(await refused.json()).toEqual({ error: "App not found" });
		expect((await h.readAppRow(id))?.deleted_at).toBeInstanceOf(Date);
		expect(await history()).toEqual(accepted);
		await restoreApp(id, "owner");
		expect(await loadApp(id)).toEqual(before);
	}
});
