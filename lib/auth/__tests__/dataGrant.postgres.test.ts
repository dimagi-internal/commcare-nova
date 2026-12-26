/** A browser grant over Project data is held by the user acting in the
 * session: the signed-in user, or the admin acting through impersonation. */
import { sql } from "kysely";
import { expect, it } from "vitest";
import { whileBlocked } from "@/__tests__/helpers/postgresBarrier";
import {
	lockProjectDataGrant,
	type ProjectDataGrant,
} from "@/lib/auth/dataGrant";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { projectRoleForInTransaction } from "@/lib/db/projectMembership";

const database = setupAppStateTestDb("data_grant_", {
	authSchema: "migrated",
});

async function session(
	id: string,
	userId: string,
	impersonatedBy: string | null = null,
): Promise<void> {
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "impersonatedBy")
		VALUES (${id}, ${`token-${id}`}, ${userId}, now() + interval '1 hour', now(), now(), ${impersonatedBy})`.execute(
		database.db(),
	);
}

async function ban(userId: string): Promise<void> {
	await database
		.pool()
		.query(
			'UPDATE auth_user SET banned = true, "banExpires" = NULL WHERE id = $1',
			[userId],
		);
}

function lock(userId: string, sessionId: string) {
	return database.withTransaction((tx) =>
		lockProjectDataGrant(tx, userId, { kind: "session", sessionId }, []),
	);
}

it("holds an ordinary session for its own active user and ends it with a ban", async () => {
	await database.seedProjectMember("worker", "project");
	await session("own", "worker");
	expect(await lock("worker", "own")).toEqual(["session", "own"]);
	await expect(lock("other", "own")).rejects.toMatchObject({
		code: "not_found",
	});
	await ban("worker");
	await expect(lock("worker", "own")).rejects.toMatchObject({
		code: "not_found",
	});
});

it("lets an active admin investigate a banned target", async () => {
	await database.seedProjectMember("target", "project");
	await database.seedProjectMember("admin", "admin-project");
	await sql`UPDATE auth_user SET role = 'admin' WHERE id = 'admin'`.execute(
		database.db(),
	);
	await session("investigation", "target", "admin");
	await ban("target");
	expect(await lock("target", "investigation")).toEqual([
		"session",
		"investigation",
	]);
});

it.each(["banned", "demoted"])(
	"ends an impersonated grant when the acting admin is %s during the wait",
	async (change) => {
		await database.seedProjectMember("target", "project");
		await database.seedProjectMember("admin", "admin-project");
		await sql`UPDATE auth_user SET role = 'admin' WHERE id = 'admin'`.execute(
			database.db(),
		);
		await session("investigation", "target", "admin");
		await expect(
			whileBlocked(
				database,
				(pg) =>
					pg.query(
						change === "demoted"
							? "UPDATE auth_user SET role = 'user' WHERE id = $1"
							: 'UPDATE auth_user SET banned = true, "banExpires" = NULL WHERE id = $1',
						["admin"],
					),
				() => lock("target", "investigation"),
				async (settled) => {
					expect(settled).toBe(false);
				},
				undefined,
				"COMMIT",
			),
		).rejects.toMatchObject({ code: "not_found" });
		/* The target's own standing never decided the grant. */
		const target = await database
			.pool()
			.query<{ banned: boolean | null }>(
				"SELECT banned FROM auth_user WHERE id = $1",
				["target"],
			);
		expect(target.rows[0]?.banned ?? false).toBe(false);
	},
);

it("waits for the membership gate before locking a session, so accepting an invitation finishes beside it", async () => {
	await database.seedProjectMember("worker", "project");
	await database.seedProjectMember("inviter", "invited-project", "owner");
	await session("own", "worker");
	/* Better Auth's acceptInvitation, in one transaction: the member row
	 * (whose statement trigger takes the gate exclusively), then the accepting
	 * session's active Project. The holder below is that transaction. */
	const outcome = await whileBlocked(
		database,
		(pg) =>
			pg.query(
				`INSERT INTO auth_member (id, "userId", "organizationId", role, "createdAt")
				VALUES ('accepted-membership', 'worker', 'invited-project', 'member', now())`,
			),
		/* A transaction that locks the grant and then reads membership, as a
		 * grant taken ahead of a membership read does. */
		() =>
			database.withTransaction(async (tx) => ({
				grant: await lockProjectDataGrant(
					tx,
					"worker",
					{ kind: "session", sessionId: "own" },
					[],
				),
				role: await projectRoleForInTransaction(tx, "worker", "project"),
			})),
		async (settled, pg) => {
			expect(settled).toBe(false);
			/* NOWAIT: a grant holding the session while it waits for the gate
			 * makes the update below a deadlock, which PostgreSQL breaks only
			 * after a second; here it fails at once. */
			await pg.query(
				"SELECT 1 FROM auth_session WHERE id = $1 FOR UPDATE NOWAIT",
				["own"],
			);
			await pg.query(
				'UPDATE auth_session SET "activeOrganizationId" = $1 WHERE id = $2',
				["invited-project", "own"],
			);
		},
		undefined,
		"COMMIT",
	);
	expect(outcome).toEqual({ grant: ["session", "own"], role: "editor" });
	const accepted = await database
		.pool()
		.query<{ active: string | null }>(
			'SELECT "activeOrganizationId" AS active FROM auth_session WHERE id = $1',
			["own"],
		);
	expect(accepted.rows[0]?.active).toBe("invited-project");
});

it.each(["session", "api-key", "oauth"] as const)(
	"rejects %s expiry while an unchanged credential row is locked",
	async (kind) => {
		await database.seedProjectMember("worker", "project");
		const pool = database.pool();
		// The deadline starts just before the
		// grant read, so neither database setup nor fixture creation spend it.
		let grant: ProjectDataGrant;
		let holdSql: string;
		if (kind === "session") {
			await session("own", "worker");
			grant = { kind, sessionId: "own" };
			holdSql = "SELECT 1 FROM auth_session WHERE id='own' FOR UPDATE";
		} else if (kind === "api-key") {
			await pool.query(`INSERT INTO auth_apikey(id,key,"referenceId","configId","createdAt","updatedAt",enabled,permissions)
				VALUES ('key','synthetic','worker','default',now(),now(),true,'{"scope":["nova.read"]}')`);
			grant = { kind, keyId: "key" };
			holdSql = "SELECT 1 FROM auth_apikey WHERE id='key' FOR UPDATE";
		} else {
			await pool.query(`INSERT INTO auth_oauth_client(id,"clientId","redirectUris","createdAt","updatedAt")
				VALUES ('client','client','[]'::jsonb,now(),now());
				INSERT INTO auth_oauth_consent(id,"clientId","userId",scopes,"createdAt","updatedAt")
				VALUES ('consent','client','worker','["nova.read"]'::jsonb,now(),now());
				INSERT INTO auth_oauth_grant_revocation("clientId","userId","revokedAt")
				VALUES ('client','worker',now()-interval '2 days')`);
			grant = {
				kind,
				clientId: "client",
				scopes: ["nova.read"],
				issuedAt: Math.floor(Date.now() / 1000) - 10,
				expiresAt: Math.floor(Date.now() / 1000) + 3600,
			};
			holdSql = `SELECT 1 FROM auth_oauth_grant_revocation WHERE "clientId"='client' FOR UPDATE`;
		}
		const authorize = () =>
			database.withTransaction((tx) =>
				lockProjectDataGrant(tx, "worker", grant, ["nova.read"]),
			);
		expect((await authorize())[0]).toBe(kind);
		let deadline: Date;
		await expect(
			whileBlocked(
				database,
				async (pg) => {
					deadline = (
						await pool.query<{ until: Date }>(
							"SELECT clock_timestamp() + interval '1.5 seconds' AS until",
						)
					).rows[0].until;
					if (grant.kind === "oauth")
						grant.expiresAt = deadline.getTime() / 1000;
					else if (grant.kind === "session")
						await pool.query(
							`UPDATE auth_session SET "expiresAt"=$1 WHERE id='own'`,
							[deadline],
						);
					else
						await pool.query(
							`UPDATE auth_apikey SET "expiresAt"=$1 WHERE id='key'`,
							[deadline],
						);
					await pg.query(holdSql);
				},
				authorize,
				async (settled, pg) => {
					expect(settled).toBe(false);
					const expired = async () =>
						(
							await pg.query<{ expired: boolean }>(
								"SELECT clock_timestamp() >= $1 AS expired",
								[deadline],
							)
						).rows[0].expired;
					expect(await expired()).toBe(false);
					await expect.poll(expired, { timeout: 5000 }).toBe(true);
				},
			),
		).rejects.toMatchObject({ code: "not_found" });
	},
);
