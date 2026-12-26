/** Cached session projections are controlled; live user authority is read from migrated Postgres. */
import { APIError } from "better-auth/api";
import { beforeEach, expect, it, vi } from "vitest";
import { deploymentSession } from "@/__tests__/helpers/deploymentSession";
import { whileBlocked } from "@/__tests__/helpers/postgresBarrier";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/server")>()),
	connection: async () => undefined,
}));

import { adminApiQueries, adminPageQueries } from "@/lib/db/admin";
import { MONTHLY_CREDIT_ALLOWANCE } from "@/lib/db/creditPolicy";
import { getCurrentPeriod } from "@/lib/db/period";
import { accrueStandaloneUsage } from "@/lib/db/usage";
import { MODEL_ROLES } from "@/lib/models";

const { getSession, signOut } = vi.hoisted(() => ({
	getSession: vi.fn(),
	signOut: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth", async () => ({
	...(await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth")),
	getAuth: async () => ({ api: { getSession, signOut } }),
}));

import {
	requireAdmin,
	requireSession,
	resolveOpenAIKey,
} from "@/lib/auth-utils";

const database = setupAppStateTestDb("auth_live_gate_", {
	authSchema: "migrated",
});
const request = new Request("http://localhost/api/admin");
let sessionId: string;
function cached(role: string, id = "actor") {
	return { user: { id, role }, session: { id: sessionId } };
}
beforeEach(async () => {
	getSession.mockReset();
	signOut.mockReset();
	await database.seedProjectMember("actor", "project", "owner");
	sessionId = (await deploymentSession(database.db(), "actor")).session.id;
});
async function role(value: string) {
	await database
		.pool()
		.query("UPDATE auth_user SET role = $1 WHERE id = $2", [value, "actor"]);
}

async function impersonate() {
	await database
		.pool()
		.query(`INSERT INTO auth_session(id,token,"userId","impersonatedBy","createdAt","updatedAt","expiresAt")
		VALUES ('acting','acting','target','actor',now(),now(),now()+interval '1 hour')`);
	getSession.mockResolvedValue({
		user: { id: "target", role: "admin" },
		session: { id: "acting", impersonatedBy: "actor" },
	});
}

it("honors promotion and immediate demotion against a conflicting cached role", async () => {
	getSession.mockResolvedValue(cached("user"));
	await role("admin");
	expect((await requireAdmin(request)).user.id).toBe("actor");
	expect(signOut).not.toHaveBeenCalled();
	getSession.mockResolvedValue(cached("admin"));
	await role("user");
	await expect(requireAdmin(request)).rejects.toMatchObject({ status: 403 });
	expect(signOut).toHaveBeenCalledOnce();
});

it("denies a never-admin without signing out and preserves denial when revocation fails", async () => {
	getSession.mockResolvedValue(cached("user"));
	await role("user");
	await expect(requireAdmin(request)).rejects.toMatchObject({ status: 403 });
	expect(signOut).not.toHaveBeenCalled();
	getSession.mockResolvedValue(cached("admin"));
	signOut.mockRejectedValueOnce(new Error("session delete unavailable"));
	await expect(requireAdmin(request)).rejects.toMatchObject({ status: 403 });
	expect(signOut).toHaveBeenCalledOnce();
});

it("checks the current role before providing page or API reads even without a layout", async () => {
	getSession.mockResolvedValue(cached("user"));
	await role("admin");
	const queries = await adminPageQueries();
	expect(queries.viewerId).toBe("actor");
	expect(await queries.profile("actor")).toMatchObject({
		id: "actor",
		role: "admin",
	});
	const period = getCurrentPeriod();
	await accrueStandaloneUsage(
		{ userId: "actor", period },
		MODEL_ROLES.documentExtractor.modelId,
		{ inputTokens: 12, outputTokens: 10 },
	);
	expect(await queries.usage("actor")).toMatchObject([
		{
			period,
			request_count: 1,
			credits_allowance: MONTHLY_CREDIT_ALLOWANCE,
			credits_consumed: 0,
			credits_bonus: 0,
		},
	]);
	expect(
		(await (await adminApiQueries(request)).detail("actor"))?.credits.balance,
	).toBe(MONTHLY_CREDIT_ALLOWANCE);
	try {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(Date.now() + 40 * 86400_000));
		expect(await queries.usage("actor")).toMatchObject([
			{
				period,
				credits_allowance: MONTHLY_CREDIT_ALLOWANCE,
				credits_consumed: 0,
			},
		]);
	} finally {
		vi.useRealTimers();
	}
	await role("user");
	getSession.mockResolvedValue(cached("admin"));
	signOut.mockRejectedValueOnce(new Error("could not sign out"));
	await expect(adminPageQueries()).rejects.toThrow("NEXT_REDIRECT");
	await expect(adminApiQueries(request)).rejects.toMatchObject({ status: 403 });
	expect(signOut).toHaveBeenCalledTimes(2);
});

it("refuses both impersonated and ordinary non-admin renders without ending either session", async () => {
	getSession.mockResolvedValue(cached("user"));
	await expect(adminPageQueries()).rejects.toThrow("NEXT_REDIRECT");
	await database.seedProjectMember("target", "project", "viewer");
	await role("admin");
	await database
		.pool()
		.query("UPDATE auth_user SET role='admin' WHERE id = 'target'");
	await impersonate();
	await expect(adminPageQueries()).rejects.toThrow("NEXT_REDIRECT");
	await expect(adminApiQueries(request)).rejects.toMatchObject({ status: 403 });
	expect(signOut).not.toHaveBeenCalled();
});

it("a live ban overrides the cached session until its actual expiry", async () => {
	getSession.mockResolvedValue(cached("user"));
	expect((await requireSession(request)).user.id).toBe("actor");
	await database
		.pool()
		.query(
			'UPDATE auth_user SET banned = true, "banExpires" = NULL WHERE id = $1',
			["actor"],
		);
	await expect(requireSession(request)).rejects.toMatchObject({ status: 401 });
	await database
		.pool()
		.query('UPDATE auth_user SET "banExpires" = $1 WHERE id = $2', [
			new Date(Date.now() - 1000),
			"actor",
		]);
	expect((await requireSession(request)).user.id).toBe("actor");
});

it("requires the session's own account and stops accepting it after deletion", async () => {
	await database.seedProjectMember("other", "project", "viewer");
	getSession.mockResolvedValue(cached("user", "other"));
	await expect(requireSession(request)).rejects.toMatchObject({ status: 401 });

	getSession.mockResolvedValue(cached("user"));
	expect((await requireSession(request)).user.id).toBe("actor");
	await database.pool().query("DELETE FROM auth_user WHERE id = 'actor'");
	await expect(requireSession(request)).rejects.toMatchObject({ status: 401 });
});

it("a failed account check is retryable and leaves the session alone", async () => {
	getSession.mockResolvedValue(cached("admin"));
	await role("admin");
	await expect(requireAdmin(request)).resolves.toMatchObject(cached("admin"));
	await database
		.pool()
		.query("ALTER TABLE auth_user RENAME TO auth_user_unavailable");
	try {
		await expect(requireSession(request)).rejects.toMatchObject({
			status: 503,
		});
		await expect(requireAdmin(request)).rejects.toMatchObject({ status: 503 });
		await expect(adminPageQueries()).rejects.toMatchObject({ code: "42P01" });
		await expect(resolveOpenAIKey(request)).resolves.toMatchObject({
			ok: false,
			status: 503,
		});
		expect(signOut).not.toHaveBeenCalled();
	} finally {
		await database
			.pool()
			.query("ALTER TABLE auth_user_unavailable RENAME TO auth_user");
	}
	await expect(requireAdmin(request)).resolves.toMatchObject(cached("admin"));
});

it("impersonation reads the acting admin ban and never grants chained admin authority", async () => {
	await database.seedProjectMember("target", "project", "viewer");
	await role("admin");
	await database
		.pool()
		.query("UPDATE auth_user SET banned = true WHERE id = $1", ["target"]);
	await impersonate();
	expect((await requireSession(request)).user.id).toBe("target");
	await expect(requireAdmin(request)).rejects.toMatchObject({
		status: 403,
		message: "Admin access denied during impersonation",
	});
	await database
		.pool()
		.query("UPDATE auth_user SET banned = true WHERE id = $1", ["actor"]);
	await expect(requireSession(request)).rejects.toMatchObject({ status: 401 });
});

it("requires both a live impersonation and current Better Auth admin authority", async () => {
	await database.seedProjectMember("target", "project", "viewer");
	await impersonate();
	try {
		vi.stubEnv("ADMIN_USER_IDS", "other");
		await role("user,admin");
		expect((await requireSession(request)).user.id).toBe("target");
		await role("user, admin");
		await expect(requireSession(request)).rejects.toMatchObject({
			status: 401,
		});
		await role("user");
		await expect(requireSession(request)).rejects.toMatchObject({
			status: 401,
		});
		vi.stubEnv("ADMIN_USER_IDS", "other,actor");
		expect((await requireSession(request)).user.id).toBe("target");
		await database.pool().query("DELETE FROM auth_session WHERE id = 'acting'");
		await expect(requireSession(request)).rejects.toMatchObject({
			status: 401,
		});
	} finally {
		vi.unstubAllEnvs();
	}
});

it("owns the activity update until PostgreSQL releases its row lock", async () => {
	getSession.mockResolvedValue(cached("user"));
	const result = await whileBlocked(
		database,
		(pg) =>
			pg.query("SELECT id FROM auth_user WHERE id = $1 FOR UPDATE", ["actor"]),
		() => requireSession(request),
		async (settled) => {
			expect(settled).toBe(false);
		},
	);
	expect(result.user.id).toBe("actor");
	const rows = await database
		.pool()
		.query('SELECT "lastActiveAt" FROM auth_user WHERE id = $1', ["actor"]);
	expect(rows.rows[0].lastActiveAt).toBeInstanceOf(Date);
});

it("reads a cookie Better Auth refused as signed out", async () => {
	getSession.mockRejectedValue(new APIError("UNAUTHORIZED"));
	await expect(requireSession(request)).rejects.toMatchObject({ status: 401 });
});

it.each([
	["the database dropped the connection", new Error("Connection terminated")],
	[
		"Better Auth could not read the session",
		new APIError("INTERNAL_SERVER_ERROR"),
	],
])(
	"answers a sign-in check that could not run (%s) as unavailable, not signed out",
	async (_name, failure) => {
		getSession.mockRejectedValue(failure);
		await expect(requireSession(request)).rejects.toMatchObject({
			status: 503,
		});
		await expect(requireAdmin(request)).rejects.toMatchObject({ status: 503 });
		// The chat route reads this result instead of catching, so the same
		// outage has to arrive as a result.
		await expect(resolveOpenAIKey(request)).resolves.toMatchObject({
			ok: false,
			status: 503,
		});
	},
);

it("refuses a cookie request that can change something from a page that isn't Nova's, before reading the session", async () => {
	getSession.mockResolvedValue(cached("user"));
	const post = (headers: Record<string, string>) =>
		new Request("http://localhost/api/commcare/changes/check", {
			method: "POST",
			headers: { host: "localhost", ...headers },
		});
	for (const site of ["same-site", "cross-site"]) {
		await expect(
			requireSession(post({ "sec-fetch-site": site })),
		).rejects.toMatchObject({ status: 403 });
		expect(
			await resolveOpenAIKey(post({ "sec-fetch-site": site })),
		).toMatchObject({ ok: false, status: 403 });
	}
	await expect(
		requireSession(post({ origin: "https://docs.commcare.app" })),
	).rejects.toMatchObject({ status: 403 });
	expect(getSession).not.toHaveBeenCalled();

	/* Nova's own page, a page's GET, and a client that is no browser all pass. */
	expect(
		(await requireSession(post({ "sec-fetch-site": "same-origin" }))).user.id,
	).toBe("actor");
	expect(
		(await requireSession(post({ origin: "http://localhost" }))).user.id,
	).toBe("actor");
	expect((await requireSession(post({}))).user.id).toBe("actor");
	expect(
		(
			await requireSession(
				new Request("http://localhost/api/apps", {
					headers: { "sec-fetch-site": "cross-site" },
				}),
			)
		).user.id,
	).toBe("actor");
});
