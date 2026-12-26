import "server-only";

import type { Kysely } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import { withSessionAdvisoryLocks } from "@/lib/db/sessionAdvisoryLock";
import {
	mediaObjectLockIdentity,
	mediaObjectProjectId,
	mediaProjectLockIdentity,
} from "./mediaObjectIdentity";

export { mediaObjectLockIdentity } from "./mediaObjectIdentity";

/**
 * A move holds both Projects exclusively in global order through staging and
 * commit. This bounds the advisory lock count to two for any number of files.
 * Ordinary readers do not participate. All writers must understand the
 * Project gate before moves can run, including during a version change.
 */
export async function withProjectMediaMoveLocks<T>(
	fromProjectId: string,
	toProjectId: string,
	body: (lockedDb: Kysely<AppDatabase>) => Promise<T>,
): Promise<T> {
	if (!fromProjectId || !toProjectId)
		throw new Error("A media move requires both Project ids.");
	return withSessionAdvisoryLocks(
		{
			exclusive: [
				mediaProjectLockIdentity(fromProjectId),
				mediaProjectLockIdentity(toProjectId),
			],
		},
		"Media move",
		body,
	);
}

/** Publication and last-reference cleanup take the Project gate shared,
 * then the canonical content lock exclusively on the same session. Different
 * files can proceed concurrently. Pending keys only need their own lock. */
export async function withMediaObjectKeyLock<T>(
	gcsObjectKey: string,
	body: (lockedDb: Kysely<AppDatabase>) => Promise<T>,
): Promise<T> {
	const projectId = mediaObjectProjectId(gcsObjectKey);
	return withSessionAdvisoryLocks(
		{
			shared:
				projectId === undefined ? [] : [mediaProjectLockIdentity(projectId)],
			exclusive: [mediaObjectLockIdentity(gcsObjectKey)],
		},
		"Media content",
		body,
	);
}
