// This file configures the initialization of Sentry on the client.
// The added config here will be used whenever a users loads a page in their browser.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { SENTRY_TUNNEL_PATH } from "./lib/hostnames";

Sentry.init({
	tunnel: { path: SENTRY_TUNNEL_PATH },
	dsn: "https://1c43ea684bc94e3c53926a2ca3ab9a51@o4511537737039872.ingest.us.sentry.io/4511537747918848",
	release: process.env.NEXT_PUBLIC_NOVA_BUILD_ID || undefined,

	/* Off on localhost — the E2E smoke suite drives the production bundle through
	 * HeadlessChrome at http://localhost, and local dev runs there too; neither
	 * should ship browser errors to PROD Sentry. A real deployment is never
	 * localhost. (The server/edge configs gate on `NOVA_DB_LOCAL_URL`, which
	 * the browser can't read.) */
	enabled:
		typeof window !== "undefined" &&
		!["localhost", "127.0.0.1"].includes(window.location.hostname),

	integrations: [
		// Keep the element path in click and input breadcrumbs. Labels can
		// contain filenames, and even a CSS class can carry the language
		// someone typed after a Markdown code fence.
		Sentry.breadcrumbsIntegration({
			dom: { maskAttribute: () => "[Filtered]" },
		}),
		Sentry.replayIntegration(),
	],
	// A Markdown fence can also supply data-sentry-* attributes. The SDK
	// copies the nearest component annotation separately from its masked path.
	beforeBreadcrumb(crumb) {
		if (
			!crumb.data ||
			(crumb.category !== "ui.click" && crumb.category !== "ui.input")
		)
			return crumb;
		const { "ui.component_name": _annotation, ...data } = crumb.data;
		return { ...crumb, data };
	},

	// Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
	tracesSampleRate: 1,

	// Define how likely Replay events are sampled.
	// This sets the sample rate to be 10%. You may want this to be 100% while
	// in development and sample at a lower rate in production
	replaysSessionSampleRate: 0.1,

	// Define how likely Replay events are sampled when an error occurs.
	replaysOnErrorSampleRate: 1.0,

	/* `dataCollection` stays at the SDK default, which infers the user's IP.
	 * Browser events carry no cookies, so that is the whole of what it adds.
	 * The server and edge configs restrict it (`sentry.dataCollection.ts`). */
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
