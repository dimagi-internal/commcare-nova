import { getMigrations } from "better-auth/db/migration";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAuth } from "@/lib/auth";
import { runAuthAppMigrations } from "@/lib/auth/migrate";
import { signSessionCookie } from "@/lib/auth/sessionCookie";
import { authMigrateOptions } from "@/lib/auth-migrate-options";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import { MCP_RESOURCE_URL } from "@/lib/hostnames";
import { slugForName } from "@/lib/projects/slug";

const database = setupPerTestDatabase({
	databaseNamePrefix: "auth_configuration_",
	schema: "migrated",
	establishLocalMigrationAuthority: true,
	prepareTemplate: async (db, pool) => {
		const { runMigrations } = await getMigrations(authMigrateOptions(pool));
		await runMigrations();
		await runAuthAppMigrations(db);
	},
});
const origin = "http://localhost:3000";
const secret = "native-auth-configuration-secret-at-least-32-characters";
beforeEach(() => {
	vi.stubEnv("BETTER_AUTH_SECRET", secret);
	vi.stubEnv("BETTER_AUTH_URL", origin);
});
afterEach(() => vi.unstubAllEnvs());

it("admits ten Google callbacks per client in a minute, then reopens after the window", async () => {
	const auth = createAuth(database.pool);
	// Enable the production limiter in test mode, keeping its rules and storage.
	(await auth.$context).rateLimit.enabled = true;
	async function callback(ip: string) {
		// No state or code. An admitted callback follows Better Auth's
		// incomplete sign-in redirect without ever contacting Google.
		const response = await auth.handler(
			new Request(`${origin}/api/auth/callback/google`, {
				headers: { "x-nova-client-ip": ip },
			}),
		);
		await response.body?.cancel();
		return response.status;
	}
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const start = Date.now();
		const ip = "192.0.2.4";
		for (let i = 0; i < 10; i++) expect(await callback(ip)).toBe(302);
		expect(await callback(ip)).toBe(429);
		expect(
			(await database.pool.query("SELECT count FROM auth_rate_limit")).rows,
		).toEqual([{ count: 10 }]);
		expect(await callback("192.0.2.5")).toBe(302);
		vi.setSystemTime(start + 59_999);
		expect(await callback(ip)).toBe(429);
		vi.setSystemTime(start + 60_000);
		expect(await callback(ip)).toBe(302);
	} finally {
		vi.useRealTimers();
	}
});

it("retries a failed pool acquisition and shares the recovered auth instance", async () => {
	vi.resetModules();
	const connection = await import("@/lib/case-store/postgres/connection");
	const poolGetter = vi
		.spyOn(connection, "getCaseStorePool")
		.mockResolvedValue(database.pool);
	const outage = new Error("Controlled database connection failure");
	poolGetter.mockRejectedValueOnce(outage);
	try {
		const { getAuth } = await import("@/lib/auth");
		await expect(getAuth()).rejects.toBe(outage);

		const [auth, concurrent] = await Promise.all([getAuth(), getAuth()]);
		const context = await auth.$context;
		await context.checkSchema?.();
		expect(concurrent).toBe(auth);
		expect(await getAuth()).toBe(auth);
		expect(poolGetter).toHaveBeenCalledTimes(2);
		const resources = await database.pool.query(
			"SELECT identifier FROM auth_oauth_resource",
		);
		expect(resources.rows).toHaveLength(1);
		const response = await auth.handler(new Request(`${origin}/api/auth/ok`));
		await response.body?.cancel();
		expect(response.status).toBe(200);
	} finally {
		poolGetter.mockRestore();
	}
});

it("keeps auth available after resource seeding fails and retries on resource access", async () => {
	// The migrated template already carries Nova's canonical resource. Remove
	// it so only the provider's successful retry can recreate this row.
	await database.pool.query("DELETE FROM auth_oauth_resource");
	const outage = new Error("Controlled database connection failure");
	const connect = vi.spyOn(database.pool, "connect");
	connect.mockRejectedValueOnce(outage);
	try {
		const auth = createAuth(database.pool);
		await auth.$context;
		expect(connect).toHaveBeenCalled();
		connect.mockRestore();
		expect(
			(await database.pool.query("SELECT identifier FROM auth_oauth_resource"))
				.rows,
		).toEqual([]);
		const response = await auth.handler(new Request(`${origin}/api/auth/ok`));
		await response.body?.cancel();
		expect(response.status).toBe(200);
		await auth.api.registerOAuthClient({
			body: {
				client_name: "Resource recovery client",
				redirect_uris: ["https://client.example.test/callback"],
				token_endpoint_auth_method: "none",
			},
		});
		expect(
			(await database.pool.query("SELECT identifier FROM auth_oauth_resource"))
				.rows,
		).toEqual([{ identifier: MCP_RESOURCE_URL }]);
	} finally {
		connect.mockRestore();
	}
});

it("actual OAuth registration records allowed capabilities without granting user authorization", async () => {
	const auth = createAuth(database.pool);
	const common = {
		redirect_uris: ["https://client.example.test/callback"],
		token_endpoint_auth_method: "none" as const,
	};
	const baseline = await auth.api.registerOAuthClient({
		body: { ...common, client_name: "Baseline native client" },
	});
	const capabilities = [
		"email",
		"nova.hq.import",
		"nova.hq.read",
		"nova.hq.write",
		"nova.projects.data.export",
		"nova.preview.search.read",
		"nova.preview.search.write",
		"nova.projects.read",
		"nova.projects.write",
		"nova.read",
		"nova.write",
		"offline_access",
		"openid",
		"profile",
	].sort();
	expect(baseline.scope?.split(" ").sort()).toEqual(capabilities);
	const delegated = await auth.api.registerOAuthClient({
		body: {
			...common,
			client_name: "Delegated native client",
			scope:
				"openid nova.read nova.hq.read nova.hq.write nova.projects.read nova.projects.write",
		},
	});
	expect(delegated.scope?.split(" ").sort()).toEqual(capabilities);
	await expect(
		auth.api.registerOAuthClient({
			body: {
				...common,
				client_name: "Forbidden native client",
				scope: "openid nova.admin",
			},
		}),
	).rejects.toMatchObject({ statusCode: 400 });
	const rows = await database.pool.query(
		"SELECT name, scopes FROM auth_oauth_client ORDER BY name",
	);
	expect(rows.rows.map((row) => row.name)).toEqual([
		"Baseline native client",
		"Delegated native client",
	]);
	expect(rows.rows.map((row) => [...row.scopes].sort())).toEqual([
		capabilities,
		capabilities,
	]);
	const context = await auth.$context;
	const now = new Date();
	await context.adapter.create({
		model: "user",
		forceAllowId: true,
		data: {
			id: "oauth-user",
			name: "OAuth user",
			email: "oauth@dimagi.com",
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	await context.adapter.create({
		model: "session",
		data: {
			token: "oauth-token",
			userId: "oauth-user",
			expiresAt: new Date(Date.now() + 60000),
			createdAt: now,
			updatedAt: now,
		},
	});
	const authorization = new URL(`${origin}/api/auth/oauth2/authorize`);
	authorization.search = new URLSearchParams({
		client_id: baseline.client_id,
		redirect_uri: common.redirect_uris[0],
		response_type: "code",
		scope: "openid nova.read",
		state: "native-state",
		code_challenge: "a".repeat(43),
		code_challenge_method: "S256",
	}).toString();
	const response = await auth.handler(
		new Request(authorization, {
			headers: {
				cookie: `better-auth.session_token=${signSessionCookie("oauth-token", secret)}`,
			},
		}),
	);
	await response.body?.cancel();
	expect(response.status).toBe(302);
	const location = response.headers.get("location");
	if (location === null)
		throw new Error("Authorization did not redirect to consent");
	const consent = new URL(location, origin);
	expect(consent.pathname).toBe("/consent");
	expect(consent.searchParams.get("scope")).toBe("openid nova.read");
	expect(consent.searchParams.get("state")).toBe("native-state");

	for (const table of [
		"auth_oauth_consent",
		"auth_oauth_access_token",
		"auth_oauth_refresh_token",
	]) {
		expect((await database.pool.query(`SELECT * FROM ${table}`)).rows).toEqual(
			[],
		);
	}
});

const organizationId = "configuration-project";

async function projectFixture() {
	const auth = createAuth(database.pool);
	const context = await auth.$context;
	await context.adapter.create({
		model: "organization",
		forceAllowId: true,
		data: {
			id: organizationId,
			name: "Protected",
			slug: organizationId,
			createdAt: new Date(),
		},
	});
	return auth;
}

async function projectSession(
	auth: ReturnType<typeof createAuth>,
	id: string,
	role?: string,
) {
	const context = await auth.$context;
	const now = new Date();
	const userId = `${id}-user`;
	const token = `${id}-token`;
	await context.adapter.create({
		model: "user",
		forceAllowId: true,
		data: {
			id: userId,
			name: id,
			email: `${id}@dimagi.com`,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	if (role)
		await context.adapter.create({
			model: "member",
			forceAllowId: true,
			data: {
				id: `${id}-membership`,
				userId,
				organizationId,
				role,
				createdAt: now,
			},
		});
	await context.adapter.create({
		model: "session",
		data: {
			token,
			userId,
			activeOrganizationId: role ? organizationId : null,
			expiresAt: new Date(Date.now() + 60000),
			createdAt: now,
			updatedAt: now,
		},
	});
	return new Headers({
		cookie: `better-auth.session_token=${signSessionCookie(token, secret)}`,
		origin,
		"content-type": "application/json",
	});
}

it("reserves Project renaming for the owner while admins can still invite and manage members", async () => {
	const auth = await projectFixture();
	const owner = await projectSession(auth, "owner", "owner");
	const rename = (headers: Headers) =>
		auth.api.updateOrganization({
			headers,
			body: { organizationId, data: { name: "Renamed" } },
		});
	for (const role of ["member", "viewer", "editor", "admin"]) {
		const headers = await projectSession(auth, role, role);
		await expect(rename(headers)).rejects.toMatchObject({ statusCode: 403 });
		await expect(
			auth.api.deleteOrganization({ headers, body: { organizationId } }),
		).rejects.toMatchObject({
			statusCode: 404,
			body: { code: "ORGANIZATION_DELETION_DISABLED" },
		});
		if (role !== "admin") continue;
		await auth.api.createInvitation({
			headers,
			body: { organizationId, email: "invitee@dimagi.com", role: "editor" },
		});
		await auth.api.updateMemberRole({
			headers,
			body: { organizationId, memberId: "viewer-membership", role: "editor" },
		});
		await auth.api.removeMember({
			headers,
			body: { organizationId, memberIdOrEmail: "member-membership" },
		});
	}
	expect(
		(await database.pool.query("SELECT name FROM auth_organization")).rows,
	).toEqual([{ name: "Protected" }]);
	expect(
		(await database.pool.query("SELECT role FROM auth_invitation")).rows,
	).toEqual([{ role: "editor" }]);
	expect(
		(
			await database.pool.query(
				"SELECT id, role FROM auth_member WHERE id IN ('viewer-membership','member-membership')",
			)
		).rows,
	).toEqual([{ id: "viewer-membership", role: "editor" }]);
	await rename(owner);
	expect(
		(await database.pool.query("SELECT name FROM auth_organization")).rows,
	).toEqual([{ name: "Renamed" }]);
});

it("keeps personal Project identity and classification server-owned", async () => {
	const auth = await projectFixture();
	const headers = await projectSession(auth, "owner", "owner");
	for (const data of [
		{ name: "Personal", slug: "personal-someone" },
		{ name: "Team", slug: "team", metadata: { personal: true } },
	]) {
		await expect(
			auth.api.createOrganization({ headers, body: data }),
		).rejects.toMatchObject({ statusCode: 400 });
	}
	for (const extra of [
		{ slug: "personal-someone" },
		{ metadata: { personal: true } },
		{ logo: "logo" },
	]) {
		await expect(
			auth.api.updateOrganization({
				headers,
				body: { organizationId, data: { name: "Different", ...extra } },
			}),
		).rejects.toMatchObject({ statusCode: 400 });
	}
	expect(
		(
			await database.pool.query(
				"SELECT name, slug, metadata, logo FROM auth_organization",
			)
		).rows,
	).toEqual([
		{ name: "Protected", slug: organizationId, metadata: null, logo: null },
	]);
	const name = "Personal care";
	const project = await auth.api.createOrganization({
		headers,
		body: { name, slug: slugForName(name) },
	});
	expect(project.name).toBe(name);
	expect(project.slug).not.toMatch(/^personal-/);
});

it("keeps ownership out of role changes, new invitations and pending invitations", async () => {
	const auth = await projectFixture();
	const headers = await projectSession(auth, "owner", "owner");
	await projectSession(auth, "member", "viewer");
	const invited = await projectSession(auth, "invitee");
	await expect(
		auth.api.updateMemberRole({
			headers,
			body: { organizationId, memberId: "member-membership", role: "owner" },
		}),
	).rejects.toMatchObject({ statusCode: 400 });
	const email = "invitee@dimagi.com";
	await expect(
		auth.api.createInvitation({
			headers,
			body: { organizationId, email, role: ["editor", "owner"] },
		}),
	).rejects.toMatchObject({ statusCode: 400 });
	const invitation = await auth.api.createInvitation({
		headers,
		body: { organizationId, email, role: "viewer" },
	});
	for (const role of ["owner", "viewer, owner"]) {
		await database.pool.query(
			"UPDATE auth_invitation SET role=$2 WHERE id=$1",
			[invitation.id, role],
		);
		await expect(
			auth.api.acceptInvitation({
				headers: invited,
				body: { invitationId: invitation.id },
			}),
		).rejects.toMatchObject({ statusCode: 400 });
	}
	expect(
		(await database.pool.query("SELECT role FROM auth_member ORDER BY role"))
			.rows,
	).toEqual([{ role: "owner" }, { role: "viewer" }]);
	expect(
		(await database.pool.query("SELECT status FROM auth_invitation")).rows,
	).toEqual([{ status: "pending" }]);
});

it("actual organization deletion refuses before changing sessions, membership or project", async () => {
	const auth = await projectFixture();
	const headers = await projectSession(auth, "configuration", "owner");
	const request = new Request(`${origin}/api/auth/organization/delete`, {
		method: "POST",
		headers,
		body: JSON.stringify({ organizationId: "configuration-project" }),
	});
	try {
		const response = await auth.handler(request);
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "ORGANIZATION_DELETION_DISABLED",
		});
	} finally {
		if (!request.bodyUsed) await request.body?.cancel();
	}
	const project = await database.pool.query(
		"SELECT id FROM auth_organization WHERE id = 'configuration-project'",
	);
	const member = await database.pool.query(
		"SELECT id FROM auth_member WHERE id = 'configuration-membership'",
	);
	const session = await database.pool.query(
		`SELECT "activeOrganizationId" FROM auth_session WHERE token = 'configuration-token'`,
	);
	expect(project.rows).toEqual([{ id: "configuration-project" }]);
	expect(member.rows).toEqual([{ id: "configuration-membership" }]);
	expect(session.rows).toEqual([
		{ activeOrganizationId: "configuration-project" },
	]);
});

/** Every scope a Nova grant can hold but `nova.hq.import`. */
const PRE_IMPORT_SCOPES = [
	"openid",
	"offline_access",
	"profile",
	"email",
	"nova.read",
	"nova.write",
	"nova.hq.read",
	"nova.hq.write",
	"nova.projects.read",
	"nova.projects.write",
];

/** Where an authorization request by a signed-in person for `scope` goes: to the consent page, to
 *  the client with a code, or back to the client with an error. */
async function authorize(
	auth: ReturnType<typeof createAuth>,
	clientId: string,
	scope: readonly string[],
): Promise<URL> {
	const authorization = new URL(`${origin}/api/auth/oauth2/authorize`);
	authorization.search = new URLSearchParams({
		client_id: clientId,
		redirect_uri: "https://client.example.test/callback",
		response_type: "code",
		scope: scope.join(" "),
		resource: MCP_RESOURCE_URL,
		state: "import-state",
		code_challenge: "a".repeat(43),
		code_challenge_method: "S256",
	}).toString();
	const response = await auth.handler(
		new Request(authorization, {
			headers: {
				cookie: `better-auth.session_token=${signSessionCookie("import-token", secret)}`,
			},
		}),
	);
	await response.body?.cancel();
	expect(response.status).toBe(302);
	const location = response.headers.get("location");
	if (location === null) throw new Error("Authorization did not redirect");
	return new URL(location, origin);
}

it("sends new HQ import and Preview search scopes to consent when the standing grant lacks them", async () => {
	const auth = createAuth(database.pool);
	const client = await auth.api.registerOAuthClient({
		body: {
			client_name: "Standing native client",
			redirect_uris: ["https://client.example.test/callback"],
			token_endpoint_auth_method: "none",
		},
	});
	const context = await auth.$context;
	const now = new Date();
	await context.adapter.create({
		model: "user",
		forceAllowId: true,
		data: {
			id: "import-user",
			name: "Import user",
			email: "import@dimagi.com",
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	await context.adapter.create({
		model: "session",
		data: {
			token: "import-token",
			userId: "import-user",
			expiresAt: new Date(Date.now() + 60000),
			createdAt: now,
			updatedAt: now,
		},
	});
	/* The person approved the full original set before import and Preview search had their own scopes. */
	await context.adapter.create({
		model: "oauthConsent",
		data: {
			clientId: client.client_id,
			userId: "import-user",
			scopes: PRE_IMPORT_SCOPES,
			resources: [MCP_RESOURCE_URL],
			createdAt: now,
			updatedAt: now,
		},
	});

	/* What they approved is still theirs without asking. */
	const standing = await authorize(auth, client.client_id, PRE_IMPORT_SCOPES);
	expect(standing.origin).toBe("https://client.example.test");
	expect(standing.searchParams.get("code")).not.toBeNull();

	/* Asking for the import scope too takes the person to consent, whatever they approved before. */
	const widened = await authorize(auth, client.client_id, [
		...PRE_IMPORT_SCOPES,
		"nova.hq.import",
	]);
	expect(widened.pathname).toBe("/consent");
	expect(widened.searchParams.get("scope")?.split(" ")).toContain(
		"nova.hq.import",
	);

	for (const scope of [
		"nova.preview.search.read",
		"nova.preview.search.write",
	]) {
		const expanded = await authorize(auth, client.client_id, [
			...PRE_IMPORT_SCOPES,
			scope,
		]);
		expect(expanded.pathname).toBe("/consent");
		expect(expanded.searchParams.get("scope")?.split(" ")).toContain(scope);
	}

	for (const table of ["auth_oauth_access_token", "auth_oauth_refresh_token"])
		expect((await database.pool.query(`SELECT * FROM ${table}`)).rows).toEqual(
			[],
		);
});
