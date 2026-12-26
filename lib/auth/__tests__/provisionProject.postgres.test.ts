import { beforeEach, expect, it } from "vitest";
import { whileBlocked } from "@/__tests__/helpers/postgresBarrier";
import { resolveActiveProjectId } from "@/lib/auth-utils";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	ensurePersonalProject,
	personalProjectSlug,
} from "../provisionProject";

const h = setupAppStateTestDb("personal_project_", { authSchema: "migrated" });
const userId = "personal-owner";

beforeEach(async () => {
	await h.seedProjectMember(userId, "shared", "editor");
});

function fallback(activeOrganizationId?: string) {
	const now = new Date();
	return resolveActiveProjectId({
		user: {
			id: userId,
			email: "owner@dimagi.com",
			name: "Owner",
			emailVerified: true,
			banned: false,
			createdAt: now,
			updatedAt: now,
		},
		session: {
			id: "session",
			userId,
			token: "synthetic",
			activeOrganizationId,
			createdAt: now,
			updatedAt: now,
			expiresAt: new Date(Date.now() + 60_000),
		},
	});
}

it("resolves concurrent first sign-ins to one personal Project and one owner", async () => {
	const [first, second] = await Promise.all([fallback(), fallback("revoked")]);
	expect(first).toBe(second);
	expect(first).not.toBe("shared");
	expect(await ensurePersonalProject(userId)).toBe(first);
	const members = await h
		.pool()
		.query('SELECT "userId", role FROM auth_member WHERE "organizationId"=$1', [
			first,
		]);
	expect(members.rows).toEqual([{ userId, role: "owner" }]);
});

it.each(["missing", "viewer", "shared"] as const)(
	"refuses a conflicting personal slug (%s) without adopting the Project or granting membership",
	async (condition) => {
		const project = await ensurePersonalProject(userId);
		if (condition === "shared") {
			await h
				.pool()
				.query("UPDATE auth_organization SET metadata = NULL WHERE id=$1", [
					project,
				]);
		} else if (condition === "missing") {
			await h
				.pool()
				.query('DELETE FROM auth_member WHERE "organizationId"=$1', [project]);
		} else {
			await h
				.pool()
				.query(
					`UPDATE auth_member SET role = 'viewer' WHERE "organizationId"=$1`,
					[project],
				);
		}
		await expect(fallback("revoked")).rejects.toThrow("personal Project");
		expect(await fallback("shared")).toBe("shared");
		const membership = await h
			.pool()
			.query('SELECT role FROM auth_member WHERE "organizationId"=$1', [
				project,
			]);
		expect(membership.rows).toEqual(
			condition === "missing"
				? []
				: [{ role: condition === "viewer" ? "viewer" : "owner" }],
		);
	},
);

it("checks the winner of a slug race before returning it to a new session", async () => {
	await expect(
		whileBlocked(
			h,
			(pg) =>
				pg.query(
					`INSERT INTO auth_organization (id, name, slug, metadata, "createdAt")
			 VALUES ('foreign', 'Another Project', $1, '{"personal":true}', now())`,
					[personalProjectSlug(userId)],
				),
			() => fallback(),
			async (settled) => {
				expect(settled).toBe(false);
			},
			undefined,
			"COMMIT",
		),
	).rejects.toThrow("owner membership");
	expect(
		(
			await h
				.pool()
				.query(`SELECT 1 FROM auth_member WHERE "organizationId"='foreign'`)
		).rows,
	).toEqual([]);
});
