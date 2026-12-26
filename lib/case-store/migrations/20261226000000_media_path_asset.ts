import { type Kysely, sql } from "kysely";

/**
 * Deleting even an unattached pending upload checks the media path ledger
 * for referencing rows. Its primary key leads with deployment_id and cannot
 * bound that check by asset. Keep each attempt's cascade local to its id.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE INDEX app_deployment_media_paths_asset_idx
		ON public.app_deployment_media_paths (media_asset_id)`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error("The media asset lookup index is forward-only.");
}
