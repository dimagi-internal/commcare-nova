import "../../instrumentation-client";
import * as Sentry from "@sentry/nextjs";

// Nova disables the SDK on loopback. Install just the breadcrumb integration
// selected by the real client config, keeping all reporting disabled.
const client = Sentry.getClient();
if (client?.getOptions().enabled !== false)
	throw new Error("Expected a disabled Sentry client on loopback");
const breadcrumbs = client
	.getOptions()
	.integrations.find((integration) => integration.name === "Breadcrumbs");
if (!breadcrumbs) throw new Error("Missing browser breadcrumbs");
client.addIntegration(breadcrumbs);

const api = {
	read: () => Sentry.getIsolationScope().getScopeData().breadcrumbs,
	measure: async () => {
		const envelopes: unknown[] = [];
		const unsubscribe = client.on("beforeEnvelope", (envelope) => {
			envelopes.push(envelope);
		});
		try {
			Sentry.startInactiveSpan({
				name: "synthetic measurement",
				op: "ui.webvital.lcp",
				attributes: {
					"url.full": "https://example.test/build/app/module/cases/private-id",
					"http.request.header.referer": [
						"https://example.test/build/app/module/cases/private-header",
					],
					"test.labels": ["kept-label"],
					"browser.web_vital.inp.target": "input#private-id",
					"browser.web_vital.lcp.element": "button[title=private-name]",
					"browser.web_vital.lcp.id": "private-id",
					"browser.web_vital.lcp.url": "https://example.test/private-address",
					"browser.web_vital.cls.source.2": "input.private-class",
					"browser.web_vital.lcp.size": 4567,
				},
			}).end();
			Sentry.startInactiveSpan({
				name: "/build/app/module/cases/private-id",
				op: "navigation",
			}).end();
			Sentry.captureEvent({
				message: "synthetic diagnostic",
				extra: { url: "/build/app/module/cases/private-legacy" },
				transaction: "/build/app/module/cases/private-id",
				request: {
					url: "https://example.test/build/app/module/cases/private-request",
					headers: {
						Referer:
							"https://example.test/build/app/module/cases/private-referrer",
					},
				},
			});
			await client.flush();
			return JSON.stringify(envelopes);
		} finally {
			unsubscribe();
		}
	},
	close: () => Sentry.close(),
};
declare global {
	interface Window {
		sentryBreadcrumbs: typeof api;
	}
}
window.sentryBreadcrumbs = api;
