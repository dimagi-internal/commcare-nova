import type { ExhaustiveDataCollection } from "@sentry/nextjs";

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
