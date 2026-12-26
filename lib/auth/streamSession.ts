import type { Session } from "@/lib/auth";
import { readSession } from "@/lib/auth-utils";

/** readSession rechecks the live row and acting account on every tick.
 * Require the same identity that opened the stream, even if the replacement
 * session would have access too. Let lookup errors reach the cadence so it
 * can retry without disconnecting an authorized viewer. */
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
			(original.session.impersonatedBy ?? null)
	);
}
