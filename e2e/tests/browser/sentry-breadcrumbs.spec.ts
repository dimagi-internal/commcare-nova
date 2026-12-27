import { componentPeer } from "../../lib/componentPeer";
import { expect, test } from "../../lib/fixtures";
import type {} from "../../lib/sentry-breadcrumbs-client";
import type {} from "../../lib/sentry-replay-client";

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
		await page.evaluate(() => {
			history.pushState({}, "", "/build/app/module/cases/private-navigation");
			history.pushState({}, "", "/build/app/module/results");
		});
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
		const spans = await page.evaluate(() => window.sentryBreadcrumbs.measure());
		expect(spans).toContain("synthetic measurement");
		expect(spans).toContain("synthetic diagnostic");
		expect(spans).toContain("Case detail");
		expect(spans).toContain("kept-label");
		expect(spans).toContain("browser.web_vital.lcp.size");
		expect(spans).toContain("4567");
		expect(spans).not.toContain("private-");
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

for (const phase of ["load", "navigation", "buffer reset"] as const) {
	test(`Replay keeps case addresses off the wire on ${phase}`, async ({
		page,
	}) => {
		const peer = await componentPeer(
			"e2e/lib/sentry-replay-client.ts",
			[],
			{},
			{ "process.env": "{}" },
		);
		try {
			const address = "/build/app/module/cases/private-123%2F456";
			if (phase === "load") {
				await page.addInitScript((url) => {
					if (window === window.top && location.protocol === "http:")
						history.replaceState({}, "", url);
				}, address);
			}
			await page.goto(
				phase === "buffer reset" ? peer.origin + "/?buffer" : peer.origin,
			);
			if (phase !== "load") {
				await page.evaluate((url) => {
					history.pushState({}, "", url);
					history.pushState({}, "", "/build/app/module/results");
				}, address);
			}
			if (phase === "buffer reset")
				await page.evaluate(() => window.sentryReplay.resetBuffer());
			await page.getByRole("checkbox").check();
			const recording = await page.evaluate(() => window.sentryReplay.read());
			expect(recording).toBe("");
		} finally {
			try {
				await page.evaluate(async () => {
					await window.sentryReplay?.close();
				});
			} finally {
				await peer.close();
			}
		}
	});
}

test("Replay keeps the page layout without DOM case identifiers, reference text or rich editor content", async ({
	page,
}) => {
	const peer = await componentPeer(
		"e2e/lib/sentry-replay-client.ts",
		[],
		{},
		{
			"process.env": "{}",
		},
	);
	try {
		// An older document can still supply the full referrer. Keep this
		// unrelated page's recording without the previous page's case ID.
		const referer = `${peer.origin}/build/app/module/cases/private-previous`;
		await page.goto(peer.origin, { referer });
		expect(await page.evaluate(() => document.referrer)).toBe(referer);
		await page.evaluate(() => {
			const button = document.createElement("button");
			button.className = "case-row-layout";
			button.dataset.caseResultAction = "private-case";
			button.dataset.refRaw = "private-property";
			button.name = "private-name";
			button.title = "private-filename";
			button.ariaLabel = "private-label";
			button.textContent = "private-content";
			const editor = document.createElement("div");
			editor.className = "ProseMirror";
			const code = document.createElement("code");
			code.className = "language-private-author";
			code.textContent = "private-source";
			editor.append(code);
			document.body.append(button, editor);
			for (const href of [
				"https://example.test/private-link",
				"geo:0,0?q=private-place",
				"tel:private-phone",
				"/android-preview/start?worker=private-worker",
			]) {
				const link = document.createElement("a");
				link.href = href;
				document.body.append(link);
			}
		});
		const row = page.getByRole("button", { name: "private-label" });
		await row.click();
		await row.evaluate((element) => {
			element.dataset.caseResultAction = "private-replacement";
			element.dataset.state = "selected-row";
			const link = document.querySelector<HTMLAnchorElement>(".initial-view a");
			if (!link) throw new Error("Missing initial link");
			link.href = "tel:private-replacement-phone";
			const label = document.querySelector<HTMLLabelElement>(
				".initial-view label",
			);
			const choice = label?.querySelector("input");
			const option = document.querySelector<HTMLOptionElement>(
				".initial-view option",
			);
			if (!label || !choice || !option)
				throw new Error("Missing initial choices");
			label.htmlFor = "private-new-choice";
			choice.id = label.htmlFor;
			choice.setAttribute("aria-describedby", "private-new-description");
			option.value = "private-new-option";
		});
		await page.getByRole("checkbox").check();
		await page.locator("code").click();
		const recording = await page.evaluate(() => window.sentryReplay.read());
		expect(recording).toContain("initial-view");
		expect(recording).toContain("case-row-layout");
		expect(recording).toContain("selected-row");
		expect(recording).toContain("ui.click");
		expect(recording).not.toContain("private-");
	} finally {
		try {
			await page.evaluate(async () => {
				await window.sentryReplay?.close();
			});
		} finally {
			await peer.close();
		}
	}
});
