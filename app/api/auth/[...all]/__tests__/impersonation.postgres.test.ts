import { applySetCookies } from "better-auth/cookies";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as authModule from "@/lib/auth";
import { sessionCookieName, signSessionCookie } from "@/lib/auth/sessionCookie";
import { getSession, requireSession } from "@/lib/auth-utils";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { GET, POST } from "../route";

// Supply the request context for the same cookie on a Server Component read.
const pageHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => pageHeaders.current }));
vi.mock("next/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/server")>()),
	connection: async () => undefined,
}));

const db = setupAppStateTestDb("auth_impersonation_", {
	authSchema: "migrated",
});
const origin = "http://localhost:3000";
const secret = "isolated-auth-route-secret-at-least-32-characters";
const organizationId = "target-project";
let auth: authModule.Auth;

beforeEach(() => {
	pageHeaders.current = new Headers();
	vi.stubEnv("BETTER_AUTH_SECRET", secret);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("ADMIN_USER_IDS", "");
	vi.stubEnv("GOOGLE_CLIENT_ID", "local-client");
	vi.stubEnv("GOOGLE_CLIENT_SECRET", "local-client-secret");
	auth = authModule.createAuth(db.pool());
	vi.spyOn(authModule, "getAuth").mockResolvedValue(auth);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function post(path: string, cookie: string, body: object = {}) {
	const request = new Request(`${origin}/api/auth/${path}`, {
		method: "POST",
		headers: { cookie, origin, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	try {
		const response = await POST(request);
		const text = await response.text();
		// Impersonation expires the old session cookie and sets its replacement
		// in the same response. A browser sends only the replacement.
		const next = new Headers({ cookie });
		applySetCookies(next, response.headers.getSetCookie());
		return {
			status: response.status,
			body: text ? (JSON.parse(text) as unknown) : null,
			cookie: next.get("cookie") ?? "",
		};
	} finally {
		if (!request.bodyUsed) await request.body?.cancel();
	}
}

// Only seed the initial admin login. Better Auth issues the impersonation
// session, compact cache and switch-back cookie through its real HTTP route.
async function impersonate() {
	await db.seedProjectMember("admin", "other-project");
	await db.seedProjectMember("target", organizationId, "owner");
	await db
		.pool()
		.query("UPDATE auth_user SET role = 'admin' WHERE id = 'admin'");
	const { internalAdapter } = await auth.$context;
	const login = await internalAdapter.createSession("admin");
	const admin = `${sessionCookieName(origin)}=${signSessionCookie(login.token, secret)}`;
	const response = await post("admin/impersonate-user", admin, {
		userId: "target",
	});
	expect(response.status).toBe(200);
	expect(response.body).toMatchObject({
		session: { impersonatedBy: "admin" },
		user: { id: "target" },
	});
	const { cookie } = response;
	expect(cookie).toContain("better-auth.session_data=");
	return cookie;
}

async function demote() {
	await db
		.pool()
		.query("UPDATE auth_user SET role = 'user' WHERE id = 'admin'");
}

function tokenOnly(cookie: string) {
	const token = cookie
		.split("; ")
		.find((pair) => pair.startsWith(`${sessionCookieName(origin)}=`));
	if (!token) throw new Error("No impersonation token");
	return token;
}

function rename(cookie: string, name: string) {
	return post("organization/update", cookie, {
		organizationId,
		data: { name },
	});
}

function sessionRequest(cookie: string) {
	return new Request(`${origin}/api/auth/get-session`, { headers: { cookie } });
}

async function ordinarySession() {
	await db.seedProjectMember("target", organizationId, "owner");
	const { internalAdapter } = await auth.$context;
	const login = await internalAdapter.createSession("target");
	const headers = new Headers({
		cookie: `${sessionCookieName(origin)}=${signSessionCookie(login.token, secret)}`,
	});
	const response = await GET(
		new Request(`${origin}/api/auth/get-session`, { headers }),
	);
	expect(await response.json()).toMatchObject({ session: { id: login.id } });
	applySetCookies(headers, response.headers.getSetCookie());
	const cookie = headers.get("cookie") ?? "";
	expect(cookie).toContain("better-auth.session_data=");
	pageHeaders.current = headers;
	return { cookie, id: login.id };
}

it.each(["deleted", "expired", "banned"] as const)(
	"refuses a cached ordinary session when %s and clears the browser's stale cookies",
	async (reason) => {
		const { cookie, id } = await ordinarySession();
		const request = sessionRequest(cookie);
		const identity = { session: { id }, user: { id: "target" } };
		await expect(getSession()).resolves.toMatchObject(identity);
		await expect(requireSession(request)).resolves.toMatchObject(identity);
		expect((await rename(cookie, "Allowed")).status).toBe(200);
		if (reason === "banned") {
			await db
				.pool()
				.query("UPDATE auth_user SET banned = true WHERE id = 'target'");
		} else {
			await db
				.pool()
				.query(
					reason === "deleted"
						? "DELETE FROM auth_session WHERE id = $1"
						: 'UPDATE auth_session SET "expiresAt" = now() WHERE id = $1',
					[id],
				);
		}
		// The signed projection is still accepted by the provider's raw reader.
		// Keep using that exact cookie for every protected request.
		await expect(
			auth.api.getSession({ headers: request.headers }),
		).resolves.toMatchObject(identity);
		await expect(getSession()).resolves.toBeNull();
		await expect(requireSession(request)).rejects.toMatchObject({
			status: 401,
		});
		expect((await rename(cookie, "Denied")).status).toBe(401);
		expect(
			(
				await db
					.pool()
					.query("SELECT name FROM auth_organization WHERE id = $1", [
						organizationId,
					])
			).rows,
		).toEqual([{ name: "Allowed" }]);

		const denied = await GET(request);
		expect(await denied.json()).toBeNull();
		expect(denied.status).toBe(200);
		expect(denied.headers.get("cache-control")).toBe("no-store");
		const updates = denied.headers.getSetCookie();
		for (const name of [
			sessionCookieName(origin),
			"better-auth.session_data",
		]) {
			expect(updates.find((line) => line.startsWith(`${name}=`))).toContain(
				"Max-Age=0",
			);
		}
		applySetCookies(pageHeaders.current, updates);
		const signedOut = await GET(
			sessionRequest(pageHeaders.current.get("cookie") ?? ""),
		);
		expect(await signedOut.json()).toBeNull();
		expect(signedOut.status).toBe(200);
		expect((await post("sign-out", cookie)).status).toBe(200);
	},
);

it("keeps the cookie for retry when the ordinary session row cannot be checked", async () => {
	const { cookie, id } = await ordinarySession();
	await db
		.pool()
		.query("ALTER TABLE auth_session RENAME TO unavailable_session");
	try {
		const request = sessionRequest(cookie);
		await expect(getSession()).rejects.toMatchObject({ code: "42P01" });
		await expect(requireSession(request)).rejects.toMatchObject({
			status: 503,
		});
		const failed = await GET(request);
		expect(await failed.text()).toBe("");
		expect(failed.status).toBe(500);
		expect(failed.headers.getSetCookie()).toEqual([]);
	} finally {
		await db
			.pool()
			.query("ALTER TABLE unavailable_session RENAME TO auth_session");
	}
	const identity = { session: { id } };
	await expect(getSession()).resolves.toMatchObject(identity);
	await expect(requireSession(sessionRequest(cookie))).resolves.toMatchObject(
		identity,
	);
	expect(await (await GET(sessionRequest(cookie))).json()).toMatchObject(
		identity,
	);
});

it("stops serving the target's session and Project permissions on demotion while allowing switch back", async () => {
	const cookie = await impersonate();
	const session = () => GET(sessionRequest(cookie));
	expect(await (await session()).json()).toMatchObject({
		user: { id: "target" },
	});
	expect((await rename(cookie, "Allowed")).status).toBe(200);

	await demote();
	const denied = await session();
	expect(await denied.json()).toMatchObject({ code: "UNAUTHORIZED" });
	expect(denied.status).toBe(401);
	expect(denied.headers.getSetCookie()).toEqual([]);
	expect((await rename(cookie, "Denied")).status).toBe(401);
	expect(
		(
			await db
				.pool()
				.query("SELECT name FROM auth_organization WHERE id = $1", [
					organizationId,
				])
		).rows,
	).toEqual([{ name: "Allowed" }]);
	const stopped = await post("admin/stop-impersonating", cookie);
	expect(stopped.status).toBe(200);
	expect(stopped.body).toMatchObject({ user: { id: "admin", role: "user" } });
	const restored = await GET(sessionRequest(stopped.cookie));
	expect(await restored.json()).toMatchObject({ user: { id: "admin" } });
	expect(restored.status).toBe(200);
});

const redirectUri = "http://localhost:3118/callback";

async function authorizationUrl() {
	const client = await auth.api.registerOAuthClient({
		body: {
			client_name: "Local client",
			application_type: "native",
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "none",
		},
	});
	const url = new URL(`${origin}/api/auth/oauth2/authorize`);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: redirectUri,
		scope: "openid nova.read",
		state: "state",
		code_challenge: "a".repeat(43),
		code_challenge_method: "S256",
	}).toString();
	return url;
}

it("processes an OAuth start as signed out when the ordinary session has been revoked", async () => {
	const { cookie, id } = await ordinarySession();
	const url = await authorizationUrl();
	await db.pool().query("DELETE FROM auth_session WHERE id = $1", [id]);
	const headers = { cookie, accept: "text/html", origin };
	const login = await GET(new Request(url, { headers }));
	await login.body?.cancel();
	expect(login.status).toBe(302);
	const signIn = new URL(login.headers.get("location") ?? "", origin);
	expect(signIn.origin).toBe(origin);
	expect(signIn.pathname).toBe("/");
	expect(signIn.searchParams.get("client_id")).toBe(
		url.searchParams.get("client_id"),
	);
	expect(signIn.searchParams.has("error")).toBe(false);

	const body = url.searchParams;
	body.set("prompt", "none");
	const request = new Request(new URL(url.pathname, origin), {
		method: "POST",
		headers,
		body,
	});
	const silent = await POST(request);
	await silent.body?.cancel();
	expect(silent.status).toBe(302);
	const refused = new URL(silent.headers.get("location") ?? "", origin);
	expect(refused.origin + refused.pathname).toBe(redirectUri);
	expect(refused.searchParams.get("state")).toBe("state");
	expect(refused.searchParams.get("error")).toBe("login_required");
	expect(refused.searchParams.has("code")).toBe(false);
});

it("refuses consent opened before demotion, without renewing a token-only session, and still signs out", async () => {
	const cookie = await impersonate();
	const url = await authorizationUrl();
	const authorize = await GET(new Request(url, { headers: { cookie } }));
	await authorize.body?.cancel();
	const consent = new URL(authorize.headers.get("location") ?? "", origin);
	expect(consent.pathname).toBe("/consent");
	const decision = (cookie: string, accept: boolean) =>
		post("oauth2/consent", cookie, {
			accept,
			oauth_query: consent.search.slice(1),
		});
	// The signed request reaches the provider while the admin is authorized.
	const declined = await decision(cookie, false);
	expect(declined.status).toBe(200);
	const declineUrl = new URL((declined.body as { url: string }).url);
	expect(declineUrl.searchParams.get("error")).toBe("access_denied");
	await demote();
	const denied = await GET(new Request(url, { headers: { cookie } }));
	await denied.body?.cancel();
	expect(denied.status).toBe(401);
	// The short-lived session is eligible for refresh without its cache or
	// don't-remember cookie. A denied request must leave the row untouched.
	const sessions = async () =>
		(
			await db
				.pool()
				.query(
					`SELECT xmin::text AS version FROM auth_session WHERE "userId" = 'target'`,
				)
		).rows;
	const before = await sessions();
	expect(before).toHaveLength(1);
	for (const accept of [false, true]) {
		const result = await decision(tokenOnly(cookie), accept);
		expect(result.status).toBe(401);
		expect(result.body).toMatchObject({ code: "UNAUTHORIZED" });
	}
	expect(await sessions()).toEqual(before);
	expect(
		(await db.pool().query("SELECT id FROM auth_oauth_consent")).rows,
	).toEqual([]);
	expect((await post("sign-out", cookie)).status).toBe(200);
	expect(await sessions()).toEqual([]);
});

it("counts refused impersonation and checks disabled paths and throttling before a token lookup", async () => {
	const cookie = tokenOnly(await impersonate());
	await demote();
	const { rateLimit } = await auth.$context;
	rateLimit.enabled = true;
	rateLimit.max = 1;
	rateLimit.window = 60;
	async function read(path: string, ip = "192.0.2.1") {
		const response = await GET(
			new Request(`${origin}/api/auth/${path}`, {
				headers: { cookie, "x-nova-client-ip": ip },
			}),
		);
		await response.body?.cancel();
		return response.status;
	}
	expect(await read("get-session")).toBe(401);
	// Make an attempted session lookup observable, even on a denied request.
	await db
		.pool()
		.query("ALTER TABLE auth_session RENAME TO unavailable_session");
	expect(await read("get-session")).toBe(429);
	expect(await read("token")).toBe(404);
	expect(await read("get-session", "192.0.2.2")).toBe(500);
});

it("fails closed when the live authority read is unavailable despite a good cached cookie", async () => {
	const cookie = await impersonate();
	// Only the authority check needs the actor's ban status on this cached read.
	await db
		.pool()
		.query("ALTER TABLE auth_user RENAME COLUMN banned TO unavailable");
	const response = await GET(
		new Request(`${origin}/api/auth/get-session`, { headers: { cookie } }),
	);
	expect(await response.text()).toBe("");
	expect(response.status).toBe(500);
});

it("lets a browser holding a revoked cookie start a fresh Google sign-in and return from it", async () => {
	const cookie = await impersonate();
	await demote();
	const signIn = await post("sign-in/social", cookie, {
		provider: "google",
		callbackURL: origin,
	});
	expect(signIn.status).toBe(200);
	const { url } = signIn.body as { url: string };
	const state = new URL(url).searchParams.get("state");
	if (!state) throw new Error("Missing sign-in state");
	// Return a provider rejection with no code so no exchange reaches Google.
	const callback = new URL(`${origin}/api/auth/callback/google`);
	callback.search = new URLSearchParams({
		state,
		error: "access_denied",
	}).toString();
	const response = await GET(
		new Request(callback, {
			headers: { cookie: signIn.cookie },
		}),
	);
	await response.body?.cancel();
	expect(response.status).toBe(302);
	const location = new URL(response.headers.get("location") ?? "", origin);
	expect(location.searchParams.get("error")).toBe("access_denied");
});
