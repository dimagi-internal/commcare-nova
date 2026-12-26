import { type Kysely, sql } from "kysely";
import type { Session } from "@/lib/auth";
import type { AuthDatabase } from "./db";

export function bootstrapAdminIds(): string[] {
	return process.env.ADMIN_USER_IDS?.split(",").filter(Boolean) ?? [];
}

/** Use with auth_user AS actor. Better Auth's admin plugin (unlike its
 * organization plugin) splits roles without trimming, and also authorizes
 * explicitly configured admin IDs. This authorizes continued impersonation
 * only. Nova's own admin pages and APIs have a separate role check. */
export function actorMayImpersonate() {
	return sql<boolean>`('admin' = ANY(string_to_array(actor.role, ','))
		OR actor.id = ANY(${bootstrapAdminIds()}::text[]))`;
}

/** A cached cookie can outlive its session. Verify the exact row without
 * extending it. An acting admin may investigate a disabled target, but a
 * ban or loss of the admin's own authority ends the investigation. */
export async function sessionRowIsCurrent(
	original: Session,
	db: Kysely<AuthDatabase>,
): Promise<boolean> {
	const { id, impersonatedBy } = original.session;
	const result = await sql`SELECT 1 FROM auth_session s
		JOIN auth_user AS actor ON actor.id = COALESCE(s."impersonatedBy", s."userId")
		WHERE s.id = ${id} AND s."userId" = ${original.user.id}
		AND s."impersonatedBy" IS NOT DISTINCT FROM ${impersonatedBy ?? null}
		AND s."expiresAt" > clock_timestamp()
		AND (actor.banned IS DISTINCT FROM true OR actor."banExpires" < clock_timestamp())
		AND (s."impersonatedBy" IS NULL OR ${actorMayImpersonate()})`.execute(db);
	return result.rows.length === 1;
}
