/**
 * Better Auth catch-all route handler.
 *
 * Handles all /api/auth/* requests: OAuth flows, session management,
 * sign-in/sign-out. Better Auth routes internally based on the path segment.
 *
 * Uses `auth.handler` directly instead of `toNextJsHandler` so the auth
 * singleton is initialized on first request via `getAuth()`, not at module
 * import time (which would crash during `next build`).
 */
import { stripAccessTokenAuthorizationScheme } from "better-auth/oauth2";
import {
	ApiError,
	OAUTH_REVOKE_MAX_BYTES,
	readBodyBytes,
} from "@/lib/apiError";
import { getAuth } from "@/lib/auth";
import { sessionRowIsCurrent } from "@/lib/auth/sessionAuthority";
import { recordOAuthGrantRevocationForToken } from "@/lib/db/oauth-consents";
import { log } from "@/lib/logger";
import {
	classifyAuthorizeResponse,
	connectionIssueUrl,
} from "@/lib/oauth/authorize-errors";

/**
 * True when a person's browser is navigating to this URL, as opposed to a
 * script calling it. Better Auth answers a fetch caller with a JSON
 * `{ redirect, url }` form of the same outcome, and that caller reads it, so
 * those responses are never rewritten.
 */
function isBrowserNavigation(req: Request): boolean {
	if ((req.headers.get("accept") ?? "").includes("application/json")) {
		return false;
	}
	const fetchMode = req.headers.get("sec-fetch-mode");
	return fetchMode === null || fetchMode.toLowerCase() === "navigate";
}

/** The parsed JSON body of a non-redirect 4xx, read from a clone so the
 * original response stays returnable. Anything unreadable is no body. */
async function readErrorBody(response: Response): Promise<unknown> {
	if (response.status < 400 || response.status >= 500) return undefined;
	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.includes("application/json")) return undefined;
	return response
		.clone()
		.json()
		.catch(() => undefined);
}

/** Even after revocation, the person can leave the session or start a
 * fresh sign-in. Google authenticates that new login through OAuth state
 * and provider credentials. Starting an account link and granting consent
 * still need the current session. */
function isSessionRecovery(req: Request, pathname: string): boolean {
	return (
		pathname === "/api/auth/callback/google" ||
		(req.method === "POST" &&
			(pathname === "/api/auth/sign-in/social" ||
				pathname === "/api/auth/sign-out" ||
				pathname === "/api/auth/admin/stop-impersonating"))
	);
}

const handler = async (req: Request) => {
	const url = new URL(req.url);
	const isOAuthRevoke =
		req.method === "POST" && url.pathname.endsWith("/oauth2/revoke");
	const isOAuthAuthorize = url.pathname.endsWith("/oauth2/authorize");

	let authReq = req;
	let revokedToken: string | null = null;
	if (isOAuthRevoke) {
		// Only tee a bounded body. Both the provider and the watermark
		// read the same accepted bytes, including for chunked requests.
		try {
			const bytes = await readBodyBytes(req, OAUTH_REVOKE_MAX_BYTES);
			authReq = new Request(req, { body: bytes.slice() });
			// Better Auth accepts URL-encoded forms only, and keeps the last
			// value of repeated keys. Refuse an ambiguous token altogether.
			const type = req.headers
				.get("content-type")
				?.split(";")[0]
				.trim()
				.toLowerCase();
			if (type === "application/x-www-form-urlencoded") {
				const tokens = (await authReq.clone().formData()).getAll("token");
				if (tokens.length > 1)
					return Response.json({ error: "invalid_request" }, { status: 400 });
				if (typeof tokens[0] === "string") {
					revokedToken = stripAccessTokenAuthorizationScheme(tokens[0]);
				}
			}
		} catch (error) {
			// A declared oversize is refused before opening the stream.
			if (!req.bodyUsed) await req.body?.cancel();
			return Response.json(
				{ error: "invalid_request" },
				{
					status: error instanceof ApiError ? error.status : 400,
				},
			);
		}
	}

	let response: Response;
	try {
		const auth = await getAuth();
		// Better Auth's own HTTP endpoints bypass Nova's session readers.
		if (req.headers.has("cookie") && !isSessionRecovery(req, url.pathname)) {
			// Read the same signed session as the router, without renewing it.
			// Ordinary sessions keep Better Auth's normal cookie-cache policy.
			const session = await auth.api.getSession({
				headers: req.headers,
				query: { disableRefresh: true },
			});
			if (
				session?.session.impersonatedBy != null &&
				!(await sessionRowIsCurrent(session))
			) {
				await authReq.body?.cancel();
				return Response.json(
					{
						code: "UNAUTHORIZED",
						message:
							"This session has ended. You can switch back to your account or sign out.",
					},
					{ status: 401, headers: { "cache-control": "no-store" } },
				);
			}
		}
		response = await auth.handler(authReq);
	} catch (err) {
		/* Better Auth catches its OWN failures and routes them through the
		 * logger bridge (`lib/auth-logger.ts`) into Sentry. An error thrown
		 * OUTSIDE that try/catch: a transport-level fault like the Google-auth
		 * token fetch's `ERR_STREAM_PREMATURE_CLOSE` surfacing through the
		 * per-request rate-limiter's database call: escapes to here, where
		 * Next would otherwise return an empty 500 that never reaches Sentry.
		 * That was the blind spot behind the prod-login outage: the whole
		 * `/api/auth/*` surface 500'd with nothing logged anywhere. Mirror it to
		 * Sentry via `log.error`, then return the same opaque 500 to the client. */
		log.error("[auth] handler threw before Better Auth could handle it", err, {
			path: url.pathname,
			method: req.method,
		});
		if (!authReq.bodyUsed && !authReq.body?.locked)
			await authReq.body?.cancel().catch((error) => {
				log.warn("[auth] request body cancellation failed", { error });
			});
		return new Response(null, { status: 500 });
	}

	if (isOAuthRevoke && response.ok && revokedToken) {
		try {
			const wrote = await recordOAuthGrantRevocationForToken(revokedToken);
			if (!wrote) {
				/* Better Auth's `/oauth2/revoke` returns 200 even for invalid
				 * tokens (RFC 7009 §2.2), so a `false` here means we couldn't
				 * classify the token as either a verifiable JWT or a refresh
				 * token in our table. With JWT signature verification in
				 * place, that's operationally interesting: a spike of these
				 * is the visible signal that token shape and watermark logic
				 * have drifted apart. */
				log.warn(
					"[auth/oauth] revoke ok but no watermark written. Token shape unrecognized",
				);
			}
		} catch (err) {
			log.error("[auth/oauth] grant revocation watermark failed", err);
			return new Response(null, { status: 500 });
		}
	}

	/* The one place this handler replaces Better Auth's answer. An authorize
	 * request Better Auth can't trust (a client id Nova no longer knows, a
	 * client address it couldn't read) is refused in the BROWSER: a redirect
	 * to `/?error=…` or a bare JSON 4xx. The MCP client that opened the tab
	 * never sees either, so it can't recover on its own, and the person is
	 * left on a page that says nothing useful. Send them to the page that
	 * explains what happened and how to reconnect. Only the classified reason
	 * travels: never the provider's code, its description, or the client id. */
	if (isOAuthAuthorize && isBrowserNavigation(req)) {
		const reason = classifyAuthorizeResponse({
			status: response.status,
			location: response.headers.get("location"),
			requestUrl: req.url,
			body: await readErrorBody(response),
		});
		if (reason) {
			await response.body?.cancel();
			return new Response(null, {
				status: 302,
				headers: { location: connectionIssueUrl(reason) },
			});
		}
	}

	return response;
};

export { handler as GET, handler as POST };
