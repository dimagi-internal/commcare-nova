/**
 * The ONE shared resolver boundary for generation-target authorization
 * (§11.1). Every surface that answers "may this caller touch this target,
 * and in which Project" resolves through here: thread target checks, stream
 * reconnect authorization, and post-materialization app resolution. No
 * caller open-codes `if (appId) … else …` authorization, and every denial —
 * a missing id, a foreign-Project id, an under-privileged member —
 * collapses to the same opaque `AppAccessError("not_found")` shape the app
 * routes have always used, so a cross-tenant probe learns nothing.
 *
 * Kept SEPARATE from `generationTargets.ts` on purpose: that module is a
 * dependency-free type leaf imported across the whole protocol layer
 * (threads, streams, usage, run summaries, the agent contexts), while this
 * one reaches the run-protocol stack (`apps`, `designSessions`, and through
 * them the commit kernel). Folding the resolver into the leaf drags that
 * stack into every type-consumer's import graph — which is exactly the
 * shape that deadlocked the agent media suites' mocked-module factories
 * (a `vi.mock` factory's dynamic import re-entered a module still
 * evaluating in the same graph).
 */

import type { Transaction } from "kysely";
import type { AppCapability } from "@/lib/auth/projectRoles";
import { AppAccessError } from "./appAccess";
import { appHeldLive } from "./apps";
import {
	type DesignSessionDoc,
	designSessionHeldLive,
	loadDesignSession,
	parsePersistedDesignSessionState,
} from "./designSessions";
import {
	authorizedGenerationRole,
	lockGenerationTargetAuthority,
} from "./generationTargetAuthority";
import {
	type GenerationTarget,
	generationTargetSchema,
} from "./generationTargets";
import { type AppDatabase, withAppTx } from "./pg";

/** A resolved, authorized generation target. `appId` is the app that carries
 * (or shares) run authority: the app target itself, or a materialized /
 * completed / edit session's bound app; null for a pre-app build session.
 * `state` is the session lifecycle; an app target always reads `active`. */
export interface ResolvedGenerationTarget {
	readonly target: GenerationTarget;
	readonly projectId: string;
	readonly role: string;
	readonly actorUserId: string;
	readonly appId: string | null;
	readonly proposedAppId: string | null;
	readonly state: "active" | "materialized" | "completed" | "abandoned";
}

/** Authorize a generation target through its current binding and membership.
 * A private design becomes a Project conversation only when its app is
 * materialized, active, and still in the same Project. */
export async function resolveGenerationTargetScope(
	target: GenerationTarget,
	userId: string,
	required: AppCapability = "view",
): Promise<ResolvedGenerationTarget> {
	return withAppTx((tx) =>
		resolveGenerationTargetScopeInTransaction(tx, target, userId, required),
	);
}

/** Keep the same authorization through additional reads on this transaction. */
export async function resolveGenerationTargetScopeInTransaction(
	tx: Transaction<AppDatabase>,
	target: GenerationTarget,
	userId: string,
	required: AppCapability,
): Promise<ResolvedGenerationTarget> {
	const parsed = generationTargetSchema.safeParse(target);
	if (!parsed.success) throw new AppAccessError("not_found");
	const authority = await lockGenerationTargetAuthority(tx, parsed.data);
	if (!authority) throw new AppAccessError("not_found");
	const role = await authorizedGenerationRole(tx, authority, userId, required);
	if (role === null) throw new AppAccessError("not_found");
	const state = parsePersistedDesignSessionState(
		authority.session?.state ?? "active",
	);
	if (state === "retired") throw new AppAccessError("not_found");
	return {
		target: parsed.data,
		projectId: authority.projectId,
		role,
		actorUserId: userId,
		appId: authority.appId,
		proposedAppId: authority.session?.proposed_app_id ?? null,
		state,
	};
}

/** A first save can transfer a run after admission and before the very
 * next pause. This lookup only directs the caller to the correct row.
 * The writer must still lock it and prove the exact current holder. */
export async function currentGenerationHolderTarget(
	target: GenerationTarget,
): Promise<GenerationTarget | null> {
	if (target.kind === "app") return target;
	const session = await loadDesignSession(target.designSessionId);
	if (!session || session.state === "retired") return null;
	return session.app_id === null
		? target
		: { kind: "app", appId: session.app_id };
}

/**
 * Whether ANY run currently holds this target live — the stream endpoint's
 * dead-run fallback signal, target-polymorphic (`appHeldLive` /
 * `designSessionHeldLive`). Read-only.
 *
 * Run authority delegates to a bound app exactly as the thread writers'
 * lock order does (§11.7): a session that carries an `app_id` — a
 * materialized build whose run transferred its holder to the app row, or an
 * edit session whose app was always the sole authority — answers with the
 * APP's liveness. A stream keeps its design-session target for its whole
 * life, so without the delegation a reconnect after materialization would
 * read the terminal session row and cut a still-live run's tail.
 */
export async function generationTargetHeldLive(
	target: GenerationTarget,
): Promise<boolean> {
	const holder = await currentGenerationHolderTarget(target);
	if (!holder) return false;
	return holder.kind === "app"
		? appHeldLive(holder.appId)
		: designSessionHeldLive(holder.designSessionId);
}

/** Load the design session behind a target, for callers that already
 * authorized it and need the session's lifecycle columns. */
export async function loadResolvedDesignSession(
	target: GenerationTarget,
): Promise<DesignSessionDoc | null> {
	return target.kind === "design-session"
		? loadDesignSession(target.designSessionId)
		: null;
}
