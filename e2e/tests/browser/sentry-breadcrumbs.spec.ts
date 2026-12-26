import { componentPeer } from "../../lib/componentPeer";
import { expect, test } from "../../lib/fixtures";
import type {} from "../../lib/sentry-breadcrumbs-client";

test("Sentry keeps the clicked and edited element kinds without their private attributes", async ({
	page,
}) => {
	const peer = await componentPeer(
		"e2e/lib/sentry-breadcrumbs-client.ts",
		[],
		{},
		{
			"process.env": "{}",
		},
	);
	try {
		await page.goto(peer.origin);
		await page.evaluate(() => {
			const button = document.createElement("button");
			button.ariaLabel = "Preview private-file.jpg";
			button.title = "Open private-form";
			button.textContent = "Preview";
			const input = document.createElement("input");
			input.name = "private-property";
			input.id = "private-id";
			input.className = "language-private-tag";
			const group = document.createElement("div");
			group.dataset.sentryComponent = "private-annotation";
			group.append(button, input);
			document.body.append(group);
		});
		await page
			.getByRole("button", { name: "Preview private-file.jpg" })
			.click();
		await page.getByRole("textbox").press("a");
		const crumbs = await page.evaluate(() => window.sentryBreadcrumbs.read());
		expect(crumbs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					category: "ui.click",
					message: expect.stringContaining("button"),
				}),
				expect.objectContaining({
					category: "ui.input",
					message: expect.stringContaining("input"),
				}),
			]),
		);
		expect(JSON.stringify(crumbs)).not.toContain("private-");
	} finally {
		try {
			await page.evaluate(async () => {
				await window.sentryBreadcrumbs?.close();
			});
		} finally {
			await peer.close();
		}
	}
});
