import { sql } from "kysely";
import { ApiError } from "@/lib/apiError";
import type { Session } from "@/lib/auth";
import { readSession, requireSession } from "@/lib/auth-utils";
import { getAuthDb } from "./db";

/** A cached cookie can outlive its session. Verify the original row without
 * extending it. An administrator acting as someone else must still hold that
 * role, even when the target's own account has been disabled. */
async function sessionRowIsCurrent(original: Session): Promise<boolean> {
	const { id, impersonatedBy } = original.session;
	const actor = impersonatedBy ?? null;
	const db = await getAuthDb();
	const result = await sql`SELECT 1 FROM auth_session s
		WHERE s.id = ${id} AND s."userId" = ${original.user.id}
		AND s."impersonatedBy" IS NOT DISTINCT FROM ${actor}
		AND s."expiresAt" > clock_timestamp()
		AND (s."impersonatedBy" IS NULL OR EXISTS (
			SELECT 1 FROM auth_user WHERE id = s."impersonatedBy" AND role = 'admin'
		))`.execute(db);
	return result.rows.length === 1;
}

/** A reconnect can replay all the data it missed before the first timer tick. */
export async function requireStreamSession(req: Request): Promise<Session> {
	const session = await requireSession(req);
	if (!(await sessionRowIsCurrent(session))) {
		throw new ApiError("Authentication required", 401);
	}
	return session;
}

/** Only a confirmed refusal ends the relay. Let lookup errors reach the
 * cadence so it can retry without disconnecting an authorized viewer. */
export async function streamSessionIsCurrent(
	req: Request,
	original: Session,
): Promise<boolean> {
	const live = await readSession(req);
	return (
		live !== null &&
		live.user.id === original.user.id &&
		live.session.id === original.session.id &&
		(live.session.impersonatedBy ?? null) ===
			(original.session.impersonatedBy ?? null) &&
		(await sessionRowIsCurrent(original))
	);
}
