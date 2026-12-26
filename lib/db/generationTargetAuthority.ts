/**
 * One lock order for conversation access, transcript writers and reconnects.
 * Terminal cleanup also needs the current holder after deletion. Locking a
 * target alone never authorizes a caller to see it or submit new history.
 */
import { sql, type Transaction } from "kysely";
import { type AppCapability, roleAllowsApp } from "@/lib/auth/projectRoles";
import { DESIGN_SESSION_LEASE_COLUMNS } from "./actorGenerationGate";
import type { GenerationTarget } from "./generationTargets";
import { LEASE_COLUMNS, leaseView } from "./leaseView";
import type { AppDatabase } from "./pg";
import { projectRoleForInTransaction } from "./projectMembership";
import {
	type DesignSessionLease,
	designSessionLeaseState,
	type RunLease,
	runLeaseState,
} from "./runLiveness";

export interface LockedGenerationAuthority {
	readonly appId: string | null;
	readonly projectId: string;
	readonly deleted: boolean;
	readonly session: {
		readonly state: string;
		readonly owner_user_id: string;
		readonly proposed_app_id: string | null;
	} | null;
	readonly lease: RunLease | DesignSessionLease;
}

/** The authority lock protects the app's lifecycle and the session binding.
 * The membership gate and row stay locked through the caller's operation. */
export async function authorizedGenerationRole(
	tx: Transaction<AppDatabase>,
	authority: LockedGenerationAuthority,
	userId: string,
	required: AppCapability,
): Promise<string | null> {
	if (
		authority.deleted ||
		(authority.appId === null &&
			(authority.session?.owner_user_id !== userId ||
				authority.session.state !== "active"))
	)
		return null;
	const role = await projectRoleForInTransaction(
		tx,
		userId,
		authority.projectId,
	);
	return role !== null && roleAllowsApp(role, required) ? role : null;
}

/**
 * Lock one thread target's authority row — the first lock of every thread
 * write (fixed order: authority row → thread identity → thread row → media
 * assets).
 *
 * The authority row is held `FOR SHARE`, never `FOR UPDATE`: a thread writer
 * PROVES the holder and never transitions it. Share strength still excludes
 * every holder transition — a claim, release, settle, or reap UPDATEs the
 * row, and an UPDATE waits behind a share lock — so the lease read here
 * stands for the whole write. What share strength leaves alone is the
 * row's other share-mode traffic during a run: the `FOR SHARE`
 * authorization reads every request makes (`appAccess.ts`,
 * `caseMutationAuthorization.ts`) and the `FOR KEY SHARE` a foreign-key
 * check takes when `chat_stream_chunks` appends a row for a design-session
 * target. Snapshot writes touch only changed message parts, but a history
 * merge or Project move can still hold the transaction for longer. An
 * exclusive authority lock would park that traffic behind it, and each parked statement holds one of
 * the instance's few pooled connections, so unrelated requests on the same
 * instance fail on their acquire timeout. The run's own exclusive writers
 * (heartbeats, guarded commits, the settle) do still queue for the
 * transaction's duration; share strength frees only share-mode traffic.
 *
 * App target: the app row. Design-session target: the session's app mapping
 * is resolved WITHOUT a held lock first — a MATERIALIZED (or completed edit)
 * session delegates authority to its bound app, whose row is then the one
 * locked, then the session row (§11.7's lock order); an active pre-app
 * session locks its own row. The mapping is write-once, so that unlocked
 * read can go stale in exactly one direction: a session with no app can
 * materialize while this writer waits for its row. The pre-app arm's locked
 * read carries `app_id` to see that, releases the session lock it took (a
 * savepoint), and re-resolves through the bound-app arm, so no writer ever
 * holds the two rows in the reverse order.
 */
export async function lockGenerationTargetAuthority(
	tx: Transaction<AppDatabase>,
	target: GenerationTarget,
): Promise<LockedGenerationAuthority | null> {
	if (target.kind === "app") return lockAppAuthority(tx, target.appId);
	const mapping = await tx
		.selectFrom("design_sessions")
		.select(["app_id"])
		.where("id", "=", target.designSessionId)
		.executeTakeFirst();
	if (!mapping) return null;
	if (mapping.app_id !== null) {
		return lockAppAuthority(tx, mapping.app_id, target.designSessionId);
	}
	await sql`SAVEPOINT thread_authority`.execute(tx);
	const session = await tx
		.selectFrom("design_sessions")
		.select([
			...DESIGN_SESSION_LEASE_COLUMNS,
			"project_id",
			"proposed_app_id",
			"app_id",
		])
		.where("id", "=", target.designSessionId)
		.forShare()
		.executeTakeFirst();
	if (session?.app_id != null) {
		/* Materialized while this writer waited: give the session lock back
		 * and take the bound-app arm in its own order. The rollback restarts
		 * the subtransaction, so it is released too; both arms then continue
		 * at the same transaction level. */
		await sql`ROLLBACK TO SAVEPOINT thread_authority`.execute(tx);
		await sql`RELEASE SAVEPOINT thread_authority`.execute(tx);
		return lockAppAuthority(tx, session.app_id, target.designSessionId);
	}
	await sql`RELEASE SAVEPOINT thread_authority`.execute(tx);
	if (!session || session.state === "retired") return null;
	return {
		appId: null,
		deleted: false,
		session,
		projectId: session.project_id,
		lease: designSessionLeaseState(session),
	};
}

/** The bound-app arm: the app row, then the session row, both `FOR SHARE`. */
async function lockAppAuthority(
	tx: Transaction<AppDatabase>,
	appId: string,
	designSessionId?: string,
): Promise<LockedGenerationAuthority | null> {
	const app = await tx
		.selectFrom("apps")
		.select([...LEASE_COLUMNS, "project_id", "deleted_at"])
		.where("id", "=", appId)
		.forShare()
		.executeTakeFirst();
	if (!app) return null;
	const session =
		designSessionId === undefined
			? null
			: await tx
					.selectFrom("design_sessions")
					.select(["state", "owner_user_id", "proposed_app_id"])
					.where("id", "=", designSessionId)
					.where("app_id", "=", appId)
					.where("project_id", "=", app.project_id)
					.forShare()
					.executeTakeFirst();
	if (session === undefined || session?.state === "retired") return null;
	return {
		appId,
		deleted: app.deleted_at !== null,
		session,
		projectId: app.project_id,
		lease: runLeaseState(leaseView(app)),
	};
}
