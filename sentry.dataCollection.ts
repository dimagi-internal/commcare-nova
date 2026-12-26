import type {
	ExhaustiveDataCollection,
	replayIntegration,
	Event as SentryEvent,
} from "@sentry/nextjs";

/** The builder represents an open case as a URL segment. Case IDs are
 * arbitrary text, including percent-encoded slashes and spaces. */
export function includesCaseAddress(value: unknown): boolean {
	return (
		typeof value === "string" &&
		value.includes("/cases/") &&
		/\/build\/[^/?#]+\/[^/?#]+\/cases\/[^/?#]/.test(value)
	);
}

/** The recorder's initial URL is inside the compressed DOM snapshot.
 * A Replay processor can reject that recording together with its metadata.
 * Later segments depend on the missing snapshot, so keep the guard for
 * this document. A new document creates a fresh integration. */
export function caseReplayGuard() {
	let visited =
		typeof window !== "undefined" && includesCaseAddress(window.location.href);
	return {
		name: "NovaCaseReplayGuard",
		processEvent(event: SentryEvent) {
			if (event.type !== "replay_event") return event;
			visited ||=
				includesCaseAddress(window.location.href) ||
				!("urls" in event && Array.isArray(event.urls)) ||
				event.urls.some(includesCaseAddress);
			return visited ? null : event;
		},
	};
}

/** Replay records a separate DOM snapshot and its own interaction paths.
 * Keep the SDK's three default masks when supplying additional attribute
 * names. A rich editor can carry a whole link or reference in its markup. */
export const browserReplayPrivacy = {
	// Replay resolves hrefs before masking attributes. An address, phone
	// number or app handoff can come straight from a case or form answer.
	// Record the bounds of these elements, without their contents.
	block: [".ProseMirror", "a[href]"],
	maskAttributes: [
		"title",
		"placeholder",
		"aria-label",
		"aria-description",
		"aria-valuetext",
		"alt",
		"download",
		"name",
		// A case-backed choice can put the same value in its input ID,
		// its label target and the control's accessibility relationships.
		"id",
		"for",
		"form",
		"list",
		"headers",
		"aria-activedescendant",
		"aria-controls",
		"aria-describedby",
		"aria-details",
		"aria-errormessage",
		"aria-flowto",
		"aria-labelledby",
		"aria-owns",
		"data-sentry-component",
		"data-sentry-element",
		"data-case-result-action",
		"data-detail-case-id",
		"data-case-write-above-choice",
		"data-search-for-blank",
		"data-ref-raw",
		"data-label",
		"data-nova-prose-ref",
		"data-nova-image-src",
		"data-nova-link-href",
		"data-tree-field",
		"data-field-id",
		"data-instance-path",
		"data-banner-source",
	],
	// The replay timeline can locate a click by node ID. Drop the duplicate
	// selector, which can still name a descendant of a blocked editor.
	beforeAddRecordingEvent(event) {
		const { data } = event;
		if (
			data.tag === "breadcrumb" &&
			data.payload.category.startsWith("ui.") &&
			data.payload.message
		)
			data.payload.message = data.payload.category;
		return event;
	},
} satisfies NonNullable<Parameters<typeof replayIntegration>[0]>;

/* Header and query-parameter names that locate a person on the network. */
const networkIdentity = {
	deny: ["forwarded", "-ip", "remote-", "via", "-user"],
};

/**
 * What the server and edge SDKs may collect on their own.
 *
 * Cookies, bodies, query bindings, queue arguments, model and MCP traffic
 * and local variables can contain session tokens, case data or prompts.
 * Keep source lines for debugging and filter network identifiers out of
 * headers and URL parameters. The exhaustive type makes each new SDK
 * collection category an explicit decision during upgrades.
 *
 * `userInfo` covers only what the SDK infers (the request IP). The identity
 * `identifySentryUser` sets explicitly is always sent.
 */
export const serverDataCollection = {
	userInfo: false,
	cookies: false,
	httpHeaders: { request: networkIdentity, response: networkIdentity },
	httpBodies: [],
	urlQueryParams: networkIdentity,
	genAI: { inputs: false, outputs: false },
	mcp: { inputs: false, outputs: false },
	databaseQueryData: false,
	queues: false,
	graphQL: { document: false, variables: false },
	stackFrameVariables: false,
	frameContextLines: 5,
} satisfies ExhaustiveDataCollection;
