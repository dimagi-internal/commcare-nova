import "server-only";
import type { Transaction } from "kysely";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { lockedHqTarget } from "@/lib/db/settings";
import { DeploymentCredentialInactiveError } from "./errors";
import type { DeploymentScope, DeploymentTargetKey } from "./store";

export class HqConnectionChangedError extends DeploymentCredentialInactiveError {
	constructor() {
		super(
			"Your CommCare HQ connection changed or lost access to this project space. You can check the connection in Settings and try again.",
		);
	}
}

/** The browser or MCP grant and the selected HQ connection must both be
 * current in the transaction that admits a send. Lock only through admission,
 * never during HTTP. A reply still belongs to the write already admitted. */
export function withHqConnection(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	connectionDigest: string,
): DeploymentScope {
	return {
		...scope,
		requireOperation(tx, afterInstallationImport) {
			const check = async (db: Transaction<AppDatabase>) => {
				await scope.requireOperation?.(db, afterInstallationImport);
				if (
					!(await lockedHqTarget(
						db,
						scope.actorUserId,
						target,
						connectionDigest,
					))
				)
					throw new HqConnectionChangedError();
				// The settings row can be busy. A locked credential cannot
				// be revoked here, but its expiry clock keeps running.
				await scope.requireOperation?.(db, afterInstallationImport);
			};
			return tx ? check(tx) : withAppTx(check);
		},
	};
}
