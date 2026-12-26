import { Pool } from "pg";
import { expect, test } from "../../lib/appFixtures";
import { openPage } from "../../lib/pageLoads";

for (const destination of ["detail", "dashboard"] as const) {
	test(`admin navigation rechecks access before streaming the ${destination}`, {
		tag: "@seed:auth",
	}, async ({ page, scenario }) => {
		const connectionString = process.env.NOVA_DB_LOCAL_URL;
		if (!connectionString)
			throw new Error("This journey needs the local smoke database.");
		const pool = new Pool({ connectionString });
		const { userId, userEmail, viewerUserEmail, viewerUserId } =
			scenario.common;
		const detail = `/admin/users/${viewerUserId}`;
		const marker = `Changed after demotion ${viewerUserId}`;
		try {
			await pool.query("UPDATE auth_user SET role = 'admin' WHERE id = $1", [
				userId,
			]);
			if (destination === "detail") {
				await openPage(page, "/admin");
				const search = page.getByRole("textbox", { name: "Search users" });
				await search.fill(userEmail);
				await page.getByRole("row").filter({ hasText: userEmail }).click();
				await expect(
					page.getByRole("main").getByText(userEmail, { exact: true }),
				).toBeVisible();
				await page
					.getByRole("main")
					.getByRole("link", { name: "Admin", exact: true })
					.click();
				await search.fill(viewerUserEmail);
				await expect(
					page.getByRole("row").filter({ hasText: viewerUserEmail }),
				).toBeVisible();
			} else {
				await openPage(page, detail);
				await expect(
					page.getByRole("main").getByText(viewerUserEmail, { exact: true }),
				).toBeVisible();
			}
			// Neither the old page nor a prefetched response could contain this name.
			await pool.query("UPDATE auth_user SET role = 'user' WHERE id = $1", [
				userId,
			]);
			await pool.query("UPDATE auth_user SET name = $1 WHERE id = $2", [
				marker,
				viewerUserId,
			]);
			const target = destination === "detail" ? detail : "/admin";
			const link =
				destination === "detail"
					? page.getByRole("row").filter({ hasText: viewerUserEmail })
					: page
							.getByRole("main")
							.getByRole("link", { name: "Admin", exact: true });
			const [render] = await Promise.all([
				page.waitForResponse(
					(response) =>
						new URL(response.url()).pathname === target &&
						response.request().headers().rsc === "1",
				),
				link.click(),
			]);
			if (render.ok()) expect(await render.text()).not.toContain(marker);
			await expect(page).not.toHaveURL(/\/admin(?:\/|$)/);
			await expect(page.getByText(marker)).toHaveCount(0);

			const full = await openPage(page, target);
			expect(await full?.text()).not.toContain(marker);
			await expect(page).not.toHaveURL(/\/admin(?:\/|$)/);
			await expect(page.getByText(marker)).toHaveCount(0);
		} finally {
			await pool.end();
		}
	});
}
