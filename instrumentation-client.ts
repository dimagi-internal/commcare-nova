// This file configures the initialization of Sentry on the client.
// The added config here will be used whenever a users loads a page in their browser.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { SENTRY_TUNNEL_PATH } from "./lib/hostnames";
import { includesCaseAddress } from "./lib/routing/caseAddress";
import {
	browserReplayPrivacy,
	caseReplayGuard,
	filterBrowserCaseFields,
} from "./sentry.dataCollection";

const guard = caseReplayGuard();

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
		// include filenames, and controls can have an authored name.
		Sentry.breadcrumbsIntegration({
			dom: { maskAttribute: () => "[Filtered]" },
		}),
		guard,
		Sentry.replayIntegration(browserReplayPrivacy),
	],
	// The SDK copies the nearest component annotation separately from
	// its masked path.
	beforeBreadcrumb(crumb) {
		if (!guard.beforeBreadcrumb(crumb)) return null;
		if (
			!crumb.data ||
			(crumb.category !== "ui.click" && crumb.category !== "ui.input")
		)
			return crumb;
		const { "ui.component_name": _annotation, ...data } = crumb.data;
		return { ...crumb, data };
	},
	beforeSend(event) {
		// Keep the error when a page or its referrer names an open case.
		filterBrowserCaseFields(event);
		return event;
	},
	// Streamed Web Vitals build their own DOM selectors. Keep timings and
	// sizes without the HTML attributes, element IDs or resource addresses.
	beforeSendSpan(span) {
		if (includesCaseAddress(span.name)) span.name = "Case detail";
		for (const key of Object.keys(span.attributes)) {
			const value = span.attributes[key];
			if (
				includesCaseAddress(value) ||
				(Array.isArray(value) && value.some(includesCaseAddress)) ||
				key === "browser.web_vital.inp.target" ||
				key === "browser.web_vital.lcp.element" ||
				key === "browser.web_vital.lcp.id" ||
				key === "browser.web_vital.lcp.url" ||
				key.startsWith("browser.web_vital.cls.source.")
			)
				span.attributes[key] = "[Filtered]";
		}
		return span;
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
