import { ApiError } from "@/lib/apiError";
import type { Session } from "@/lib/auth";
import { readSession, requireSession } from "@/lib/auth-utils";
import { sessionRowIsCurrent } from "./sessionAuthority";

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
