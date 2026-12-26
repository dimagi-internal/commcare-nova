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
	close: () => Sentry.close(),
};
declare global {
	interface Window {
		sentryBreadcrumbs: typeof api;
	}
}
window.sentryBreadcrumbs = api;
