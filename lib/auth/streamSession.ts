import { sql } from "kysely";
import type { Session } from "@/lib/auth";
import { readSession } from "@/lib/auth-utils";
import { isUserActive } from "@/lib/db/api-keys";
import { getAuthDb } from "./db";

/** Only a confirmed refusal ends the relay. Let lookup errors reach the
 * cadence so it can retry without disconnecting an authorized viewer. */
export async function streamSessionIsCurrent(
	req: Request,
	original: Session,
): Promise<boolean> {
	const live = await readSession(req);
	const { id, impersonatedBy } = original.session;
	const actor = impersonatedBy ?? null;
	if (
		!live ||
		live.user.id !== original.user.id ||
		live.session.id !== id ||
		(live.session.impersonatedBy ?? null) !== actor
	)
		return false;

	// A cached cookie can outlive the session row. Check its original
	// identity and expiry without extending the session on a timer.
	const db = await getAuthDb();
	const result = await sql`SELECT 1 FROM auth_session
		WHERE id = ${id} AND "userId" = ${original.user.id}
		AND "impersonatedBy" IS NOT DISTINCT FROM ${actor}
		AND "expiresAt" > clock_timestamp()`.execute(db);
	if (!result.rows.length) return false;
	return actor === null || (await isUserActive(actor));
}
