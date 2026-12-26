import { createAuthEndpoint } from "@better-auth/core/api";
import type { BetterAuthPlugin } from "better-auth";
import { getSession, NO_STORE_HEADERS } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import type { Kysely } from "kysely";
import type { Auth } from "@/lib/auth";
import type { AuthDatabase } from "./db";
import { sessionRowIsCurrent } from "./sessionAuthority";

// Default to checking the session, including endpoints like OAuth client
// registration that can use a browser login even when one isn't required.
// Only exact routes for recovery, public data or independently authenticated
// operations may proceed with a stale session cookie.
const independentRequests = new Set([
	"POST /api/auth/sign-out",
	"POST /api/auth/admin/stop-impersonating",
	"POST /api/auth/sign-in/social",
	"GET /api/auth/callback/google",
	"POST /api/auth/callback/google",
	"GET /api/auth/ok",
	"GET /api/auth/error",
	"GET /api/auth/jwks",
	"POST /api/auth/oauth2/token",
	"POST /api/auth/oauth2/revoke",
	"POST /api/auth/oauth2/introspect",
	"GET /api/auth/oauth2/userinfo",
	"POST /api/auth/oauth2/userinfo",
	"POST /api/auth/oauth2/client/rotate-keys",
	"POST /api/auth/oauth2/public-client-prelogin",
	"GET /api/auth/mcp",
	"POST /api/auth/mcp",
	"DELETE /api/auth/mcp",
]);

// Match Better Auth's signed-out session response, including expiry of the
// token and any cache chunks. This never deletes a row or runs a sign-out.
const signedOut = createAuthEndpoint.serverOnly(
	{ method: "GET", metadata: { noStore: true } },
	async (ctx) => {
		deleteSessionCookie(ctx);
		return ctx.json(null);
	},
);

/** Better Auth HTTP handlers bypass Nova's session readers. Its onRequest
 * plugins run after disabled paths and rate limiting, before body parsing.
 * Propagate lookup failures to the route's opaque error boundary. */
export const sessionGuard = (db: Kysely<AuthDatabase>): BetterAuthPlugin => ({
	id: "nova-session-guard",
	async onRequest(request, context) {
		if (!request.headers.has("cookie")) return;
		const { pathname } = new URL(request.url);
		if (independentRequests.has(`${request.method} ${pathname}`)) return;

		// Use the provider's signed cookie and normal cache policy. The session
		// endpoint writes its result onto the context, so give this read its own
		// copy. Defer expired-row cleanup too, leaving all writes to dispatch.
		const session = await getSession<Auth["options"]>()({
			method: "GET",
			headers: request.headers,
			query: { disableRefresh: true },
			context: {
				...context,
				options: {
					...context.options,
					session: { ...context.options.session, deferSessionRefresh: true },
				},
			},
		});
		if (!session || (await sessionRowIsCurrent(session, db))) return;

		// The switch-back flow needs the impersonation cookie. Keep it in
		// place even when the acting admin has lost access to the target.
		const acting = session.session.impersonatedBy != null;
		// Both forms of the OAuth authorization endpoint can start signed
		// out. Leave client and redirect validation, sign-in and prompt=none
		// to the provider. Consent and all mutations still require a live row.
		if (
			!acting &&
			pathname === "/api/auth/oauth2/authorize" &&
			(request.method === "GET" || request.method === "POST")
		) {
			const headers = new Headers(request.headers);
			headers.delete("cookie");
			return { request: new Request(request, { headers }) };
		}
		if (
			!acting &&
			request.method === "GET" &&
			pathname === "/api/auth/get-session"
		) {
			return {
				response: await signedOut({
					context,
					headers: request.headers,
					asResponse: true,
				}),
			};
		}
		await request.body?.cancel();
		return {
			response: Response.json(
				{
					code: "UNAUTHORIZED",
					message: acting
						? "This session has ended. You can switch back to your account or sign out."
						: "This session has ended. You can sign in again.",
				},
				{ status: 401, headers: NO_STORE_HEADERS },
			),
		};
	},
});
