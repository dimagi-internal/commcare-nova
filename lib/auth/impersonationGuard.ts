import type { BetterAuthPlugin } from "better-auth";
import { getSession, NO_STORE_HEADERS } from "better-auth/api";
import type { Auth } from "@/lib/auth";
import { sessionRowIsCurrent } from "./sessionAuthority";

// Default to checking the session, including endpoints like OAuth client
// registration that can use a browser login even when one isn't required.
// Only exact routes for recovery, public data or independently authenticated
// operations may proceed with a stale impersonation cookie.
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

/** Better Auth HTTP handlers bypass Nova's session readers. Its onRequest
 * plugins run after disabled paths and rate limiting, before body parsing.
 * Propagate lookup failures to the route's opaque error boundary. */
export const impersonationGuard: BetterAuthPlugin = {
	id: "nova-impersonation-guard",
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
		if (
			session?.session.impersonatedBy == null ||
			(await sessionRowIsCurrent(session))
		)
			return;
		await request.body?.cancel();
		return {
			response: Response.json(
				{
					code: "UNAUTHORIZED",
					message:
						"This session has ended. You can switch back to your account or sign out.",
				},
				{ status: 401, headers: NO_STORE_HEADERS },
			),
		};
	},
};
