// Provision the default Project in session.create.before without re-entering
// Better Auth's router or changing the session's active organization there.
import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { isPersonalProjectMetadata } from "@/lib/projects/invitePolicy";
import { PERSONAL_PROJECT_SLUG_PREFIX } from "@/lib/projects/slug";
import { type AuthDatabase, getAuthDb } from "./db";
import { roleIsOwner } from "./projectRoles";

export function personalProjectSlug(userId: string): string {
	return `${PERSONAL_PROJECT_SLUG_PREFIX}${userId}`;
}

/** A slug arbitrates concurrent creation. It never grants access. Read the
 * classification and caller's membership in the same snapshot on both the
 * normal path and after another creator wins. Never adopt or repair a
 * conflicting Project on behalf of the person signing in. */
async function personalProject(
	db: Kysely<AuthDatabase>,
	userId: string,
): Promise<string | undefined> {
	const row = await db
		.selectFrom("auth_organization as org")
		.leftJoin("auth_member as member", (join) =>
			join
				.onRef("member.organizationId", "=", "org.id")
				.on("member.userId", "=", userId),
		)
		.select(["org.id", "org.metadata", "member.role"])
		.where("org.slug", "=", personalProjectSlug(userId))
		.executeTakeFirst();
	if (!row) return undefined;
	if (
		!isPersonalProjectMetadata(row.metadata) ||
		!row.role ||
		!roleIsOwner(row.role)
	) {
		throw new Error(
			"The personal Project is missing its private designation or owner membership.",
		);
	}
	return row.id;
}

/** Create the organization and owner membership atomically on first use.
 * The sign-in hook handles errors so a provisioning failure never prevents
 * sign-in. Project-scoped reads and writes still require a valid binding. */
export async function ensurePersonalProject(userId: string): Promise<string> {
	const db = await getAuthDb();
	const existing = await personalProject(db, userId);
	if (existing !== undefined) return existing;
	return db.transaction().execute(async (tx) => {
		const created = await tx
			.insertInto("auth_organization")
			.values({
				id: randomUUID(),
				name: "Personal",
				slug: personalProjectSlug(userId),
				logo: null,
				metadata: JSON.stringify({ personal: true }),
				createdAt: new Date(),
			})
			.onConflict((conflict) => conflict.column("slug").doNothing())
			.returning("id")
			.executeTakeFirst();
		if (!created) {
			const winner = await personalProject(tx, userId);
			if (!winner)
				throw new Error(
					"The personal Project disappeared during provisioning.",
				);
			return winner;
		}
		await tx
			.insertInto("auth_member")
			.values({
				id: randomUUID(),
				organizationId: created.id,
				userId,
				role: "owner",
				createdAt: new Date(),
			})
			.execute();
		return created.id;
	});
}
