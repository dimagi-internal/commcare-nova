import type { Transaction } from "kysely";
import { ApiError } from "@/lib/apiError";
import type { Session } from "@/lib/auth";
import { readSession } from "@/lib/auth-utils";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { log } from "@/lib/logger";
import { sessionRowIsCurrent } from "./sessionAuthority";

/** A complete replay can finish before the first cadence tick. The activity
 * write and scope lookup may both wait. Recheck the original session after
 * those waits, while the same transaction still holds the target and
 * membership locks. Release them before subscribing or writing any bytes. */
export function authorizeStreamReplay<T>(
	original: Session,
	lockScope: (tx: Transaction<AppDatabase>) => Promise<T>,
): Promise<T> {
	return withAppTx(async (tx) => {
		const scope = await lockScope(tx);
		let current: boolean;
		try {
			current = await sessionRowIsCurrent(original, tx);
		} catch (error) {
			log.error("[auth] the stream session check could not run", error);
			throw new ApiError(
				"Nova couldn't check your sign-in. Please try again in a few seconds.",
				503,
			);
		}
		if (!current) throw new ApiError("Authentication required", 401);
		return scope;
	});
}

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
