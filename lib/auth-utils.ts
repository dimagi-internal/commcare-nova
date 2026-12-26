/**
 * Auth utilities for API route handlers and Server Components.
 *
 * All routes require authenticated sessions (Google OAuth, restricted
 * to the email-domain allowlist enforced by the `databaseHooks` block
 * in `lib/auth.ts`). The server-side OPENAI_API_KEY is used for all
 * LLM calls.
 *
 * User identity is Better Auth's built-in `session.user.id` — always
 * present on valid sessions, no custom session fields needed.
 */

import * as Sentry from "@sentry/nextjs";
import { APIError } from "better-auth/api";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";
import { ApiError } from "./apiError";
import { getAuth, type Session } from "./auth";
import { getAuthDb } from "./auth/db";
import { ensurePersonalProject } from "./auth/provisionProject";
import { sessionRowIsCurrent } from "./auth/sessionAuthority";
import { CROSS_ORIGIN_REFUSAL } from "./auth-public";
import { AppAccessError, resolveProjectAccess } from "./db/appAccess";
import { log } from "./logger";

// ── Sentry user attribution ─────────────────────────────────────────

/**
 * Attach the authenticated user to Sentry's per-request isolation scope so
 * every event captured while serving this request — a thrown route error the
 * SDK auto-instruments, or a `log.error` mirror from `lib/logger.ts` — is
 * attributed to the person who hit it, by name and email rather than just an
 * IP. Set at the two session choke points below (`getSessionSafe` for route
 * handlers, `getSession` for Server Components) so no individual handler has
 * to remember to.
 *
 * Email + name ship even though `sentry.server.config.ts` restricts
 * `dataCollection`: that option governs only what the SDK harvests on its own
 * (cookies, request bodies, inferred IP) — an explicitly set user is always
 * sent. This is the controlled inverse of why PII is off there: we ship
 * the identity we choose, never the session cookie.
 */
function identifySentryUser(session: Session): void {
	Sentry.setUser({
		id: session.user.id,
		email: session.user.email,
		username: session.user.name,
	});
	/* During admin impersonation `session.user` is the impersonated target, so
	 * the event is correctly attributed to whose data context it happened in —
	 * but record the acting admin too, so an error in an impersonation session
	 * is traceable to who actually triggered it. Absent on normal sessions. */
	if (session.session.impersonatedBy) {
		Sentry.setTag("impersonatedBy", session.session.impersonatedBy);
	}
}

// ── Caller IP ───────────────────────────────────────────────────────

// Re-exported from the dependency-free `@/lib/callerIp` leaf: the MCP
// API-key route imports the helper directly from there to avoid dragging
// this barrel's heavy Better Auth + DB-pool graph into the request path.
export { callerIpFromHeaders } from "./callerIp";

// ── OpenAI-key resolution for chat-API routes ───────────────────────

/* Naming: `resolveOpenAIKey` (and the `OpenAIKey*` types below)
 * disambiguate from Nova's user-minted MCP API keys (see
 * `lib/db/api-keys.ts` and `app/(app)/settings/api-key-actions.ts`).
 * Both surfaces use "API key" in product copy; the prefix here pins
 * which one each function operates on so callers don't have to read
 * the file context to know. */

/** Successful resolution — server-shared OpenAI key + authenticated session. */
interface OpenAIKeyResolved {
	ok: true;
	apiKey: string;
	session: Session;
}

/** Failed resolution — error message and HTTP status code. */
interface OpenAIKeyError {
	ok: false;
	error: string;
	status: number;
}

type OpenAIKeyResult = OpenAIKeyResolved | OpenAIKeyError;

/**
 * Resolve the server-shared OpenAI API key for an authenticated
 * request hitting the chat surface (`/api/chat`). Requires a valid
 * session and `OPENAI_API_KEY` in the environment. Returns a
 * discriminated union so callers can handle errors without try/catch.
 *
 * Distinct from the user-minted Nova API keys managed via
 * `auth.api.{create,delete,update,verify}ApiKey` in
 * `app/(app)/settings/api-key-actions.ts` — those authenticate the MCP
 * surface; this function authorizes server-to-OpenAI LLM calls.
 */
export async function resolveOpenAIKey(req: Request): Promise<OpenAIKeyResult> {
	let session: Session | null;
	try {
		session = await getSessionSafe(req);
	} catch (error) {
		// A sign-in check that could not run is an answer too, and this
		// function's callers read answers rather than catch them.
		if (!(error instanceof ApiError)) throw error;
		return { ok: false, error: error.message, status: error.status };
	}
	if (!session) {
		return {
			ok: false,
			error: "Authentication required. Sign in with Google.",
			status: 401,
		};
	}

	await touchUser(session.user.id);

	const serverKey = process.env.OPENAI_API_KEY;
	if (!serverKey) {
		return { ok: false, error: "Server API key not configured.", status: 500 };
	}

	return { ok: true, apiKey: serverKey, session };
}

/**
 * Require an authenticated session or throw a 401.
 *
 * Used by API routes that require authentication. Throws an error suitable for
 * direct catch by `handleApiError`. Also updates the user's activity timestamp
 * so the admin dashboard reflects actual app usage, not just chat activity.
 */
export async function requireSession(req: Request): Promise<Session> {
	const session = await getSessionSafe(req);
	if (!session) {
		throw new ApiError("Authentication required", 401);
	}
	await touchUser(session.user.id);
	return session;
}

/**
 * Read the caller's admin status from `auth_user` directly, bypassing
 * Better Auth's session-cookie cache (up to 5 minutes). Both the API gate
 * (`requireAdmin`) and the RSC gate (`requireAdminAccess`) authorize on
 * this fresh read so an admin demotion takes effect on the next request,
 * not after the cache window elapses.
 */
async function readsFreshAsAdmin(userId: string): Promise<boolean> {
	const db = await getAuthDb();
	const row = await db
		.selectFrom("auth_user")
		.select("role")
		.where("id", "=", userId)
		.executeTakeFirst();
	return row?.role === "admin";
}

/**
 * Require an admin session or throw a 403.
 *
 * Authorizes on the role read FRESH from `auth_user`, not the cached
 * `session.user.role` — the session cookie caches for up to 5 minutes, so
 * trusting the cached role would keep a just-demoted admin authorized for
 * the cache window. This matches the RSC admin gate (`requireAdminAccess`),
 * which already reads fresh. Used by all admin API routes.
 */
export async function requireAdmin(req: Request): Promise<Session> {
	const session = await requireSession(req);
	/* Block impersonated sessions from admin endpoints — even if the
	 * impersonated user happens to be an admin. Prevents impersonation
	 * chains (admin → admin → impersonate again). */
	if (session.session.impersonatedBy) {
		throw new ApiError("Admin access denied during impersonation", 403);
	}
	if (!(await readsFreshAsAdmin(session.user.id))) {
		/* Demotion mid-session — cached role still says admin, the fresh
		 * read disagrees: revoke the session server-side so the stale cookie
		 * can't keep returning a session (live revocation, mirroring
		 * `requireAdminAccess`). Best-effort — a sign-out failure must not
		 * swallow the 403. A user who was NEVER an admin just gets the 403;
		 * we don't sign them out for poking an admin endpoint. */
		if (session.user.role === "admin") {
			const auth = await getAuth();
			await auth.api.signOut({ headers: req.headers }).catch(() => {});
		}
		throw new ApiError("Admin access required", 403);
	}
	return session;
}

/**
 * Whether Better Auth judged the request and refused it. It answers a missing,
 * expired or malformed cookie with null or a 4xx `APIError`. Anything else
 * means the question was never answered: the database was unreachable, Better
 * Auth failed to start, or it refused its own schema. That is not "signed out",
 * and reading it that way sends a signed-in person to a sign-in page that
 * cannot work either.
 */
function sessionWasRefused(error: unknown): boolean {
	return (
		error instanceof APIError &&
		error.statusCode >= 400 &&
		error.statusCode < 500
	);
}

/**
 * Better Auth may serve a signed snapshot for five minutes. Always check
 * that the session and its acting account are still authorized in Postgres
 * before exposing it. Only the provider can refuse a cookie with a 4xx.
 * A failed database read must reach the caller as a failed check.
 */
async function readSessionFromHeaders(
	requestHeaders: Headers,
): Promise<Session | null> {
	const auth = await getAuth();
	let session: Session | null;
	try {
		session = (await auth.api.getSession({ headers: requestHeaders })) ?? null;
	} catch (error) {
		if (sessionWasRefused(error)) return null;
		throw error;
	}
	if (!session || !(await sessionRowIsCurrent(session, await getAuthDb())))
		return null;
	identifySentryUser(session);
	return session;
}

/**
 * Read afresh for each stream check. A confirmed refusal returns null.
 * Lookup failures reach the next retry on a stream, or a 503 through
 * {@link getSessionSafe} on a new request.
 */
export function readSession(req: Request): Promise<Session | null> {
	return readSessionFromHeaders(req.headers);
}

/** The methods a browser sends from another page without the page reading the answer. */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Whether a request that can change something came from one of Nova's own
 * pages. The session cookie is `SameSite=Lax`, so a page on another site
 * never sends it on a POST; a page on another host of the same site would,
 * and could start work with the person's sign-in without reading the answer.
 * A browser names where a request came from: `Sec-Fetch-Site` (every current
 * browser), else `Origin`, whose host must be the request's own. A request
 * with neither is not a browser's, and holds the cookie only because the
 * person gave it to the client, so it passes.
 */
export function isOwnOriginRequest(req: Request): boolean {
	if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
	const site = req.headers.get("sec-fetch-site");
	if (site !== null) return site === "same-origin" || site === "none";
	const origin = req.headers.get("origin");
	if (origin === null) return true;
	const host = req.headers.get("host");
	try {
		return host !== null && new URL(origin).host === host;
	} catch {
		return false;
	}
}

/**
 * Safely attempt to retrieve the session from a request.
 *
 * Returns null for a signed-out caller ({@link readSession}), so the universal
 * revocation lock applies to every API route that authenticates through here.
 * A sign-in check that could not run is a 503, never a null: nothing was
 * decided about the caller. A request that can change something and came
 * from a page that is not Nova's own is a 403 before the cookie is read
 * ({@link isOwnOriginRequest}), so every route handler that takes a session
 * refuses it in one place.
 */
export async function getSessionSafe(req: Request): Promise<Session | null> {
	if (!isOwnOriginRequest(req)) throw new ApiError(CROSS_ORIGIN_REFUSAL, 403);
	try {
		return await readSession(req);
	} catch (error) {
		log.error("[auth] the session check could not run", error);
		throw new ApiError(
			"Nova couldn't check your sign-in just now, so nothing about your account changed. Please try again in a few seconds.",
			503,
		);
	}
}

// ── RSC Auth Functions ────────────────────────────────────────────────
// Server Component equivalents of the route handler functions above.
// Use `await headers()` from next/headers instead of `req.headers`.

/**
 * Get the session in a Server Component or Server Action.
 *
 * Wrapped in React `cache()` to deduplicate within a single RSC render pass.
 * The root layout and page-level auth checks both call `getSession()` — without
 * caching, each would be a separate database read for the same session.
 *
 * Returns null for a missing or refused session, including one revoked
 * since the cookie was cached. An unavailable check reaches the route's
 * error boundary so it can be retried without redirecting to sign-in.
 */
export const getSession = cache(async (): Promise<Session | null> => {
	/* Bail out of static prerendering before touching auth or the database.
	 * Without this, `getAuth()` initializes Better Auth (reads BETTER_AUTH_SECRET,
	 * opens the Postgres pool) before `headers()` signals dynamic rendering — the
	 * missing secret throws a warning and the session read hangs in Cloud Build
	 * where there's no database. */
	await connection();
	return readSessionFromHeaders(await headers());
});

/**
 * The caller's active Project id for tenancy-scoped reads (the app list, etc.).
 *
 * Prefers the session's stamped `activeOrganizationId` (set at session create),
 * falling back to the user's personal Project — self-healing for sessions
 * minted before Projects shipped, which never got the stamp. The fallback is a
 * cheap indexed get-or-create, so it's safe to call per request.
 *
 * `cache()`-wrapped (like `getSession`) so the layout + page both calling it in
 * one render pass share a single resolution — keyed on the `session` object,
 * which `getSession`'s own cache keeps stable within a request.
 */
export const resolveActiveProjectId = cache(
	async function resolveActiveProjectId(session: Session): Promise<string> {
		const active = session.session.activeOrganizationId;
		if (active) {
			/* Re-check membership: `organization.setActive` lets a user stamp a shared
			 * Project active, and a later removal leaves that stale stamp on their
			 * session until it's re-minted. Don't let it grant list/create access to a
			 * Project they've left — fall through to their personal one. */
			try {
				await resolveProjectAccess(session.user.id, active, "view");
				return active;
			} catch (err) {
				if (!(err instanceof AppAccessError)) throw err;
				// The stamped active Project is no longer accessible — membership
				// was revoked since the session was minted. Fall through to the
				// personal Project (secure: correctly scoped), but LOG it:
				// otherwise the user's shared apps silently vanish from their list
				// with no trace. The stale stamp clears on the next session
				// re-mint; the Project switcher reflects the active Project.
				log.warn(
					"[auth] active Project no longer accessible. Falling back to personal",
					{ userId: session.user.id, staleProjectId: active },
				);
			}
		}
		return ensurePersonalProject(session.user.id);
	},
);

/**
 * Require an authenticated session in a Server Component.
 *
 * Redirects to the landing page if not authenticated. Use for pages that
 * require sign-in (builds, settings). Also updates the user's activity
 * timestamp so page visits are reflected in the admin dashboard.
 */
export async function requireAuth(): Promise<Session> {
	const session = await getSession();
	if (!session) redirect("/");
	await touchUser(session.user.id);
	return session;
}

/**
 * Require an admin session in a Server Component.
 *
 * Reads the auth user's `role` directly from `auth_user` to bypass the
 * 5-minute session cookie cache, ensuring demotions take effect immediately.
 * A stale administrator session also gets a best-effort sign-out. Denial
 * does not depend on the sign-out succeeding.
 */
export async function requireAdminAccess(): Promise<Session> {
	const session = await requireAuth();

	/* Block impersonated sessions from admin pages — even if the target
	 * user is also an admin. This prevents impersonation chains. */
	if (session.session.impersonatedBy) {
		redirect("/");
	}

	/* Authorize on the fresh `auth_user` read (bypasses the cookie cache),
	 * so admin demotions take effect on the next page load, not after the
	 * 5-minute cache window. */
	if (!(await readsFreshAsAdmin(session.user.id))) {
		if (session.user.role === "admin") {
			const auth = await getAuth();
			await auth.api.signOut({ headers: await headers() }).catch(() => {});
		}
		redirect("/");
	}
	return session;
}

// ── Activity Tracking ──────────────────────────────────────────────

/**
 * Bump `lastActiveAt` on `auth_user`. The request owns this write through
 * completion; a failed activity update is logged without denying access.
 *
 * Logs at WARN (Cloud Logging only). This runs on every authenticated request, so a
 * Postgres slowdown / pool-saturation window would otherwise emit one Sentry
 * event per request and bury real errors. A lost activity timestamp is benign.
 */
async function touchUser(userId: string): Promise<void> {
	try {
		const db = await getAuthDb();
		await db
			.updateTable("auth_user")
			.set({ lastActiveAt: new Date() })
			.where("id", "=", userId)
			.execute();
	} catch (err) {
		log.warn("[touchUser] auth_user lastActiveAt write failed", { err });
	}
}
