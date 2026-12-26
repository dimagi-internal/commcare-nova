/** Final objects and extracts have exactly one filename after the opaque
 * Project id. Pending upload attempts live outside this namespace. */
export function mediaObjectProjectId(key: string): string | undefined {
	const prefix = "projects/";
	const end = key.lastIndexOf("/");
	return key.startsWith(prefix) && end > prefix.length
		? key.slice(prefix.length, end)
		: undefined;
}

/** Sort before every canonical "projects/" key, including extracts. */
export function mediaProjectLockIdentity(projectId: string): string {
	return `media-project:${projectId}`;
}

/** Final objects and document extracts share a Project/hash lock across
 * extensions. Pending upload keys remain specific to their attempt. */
export function mediaObjectLockIdentity(gcsObjectKey: string): string {
	const match = /^(projects\/.+\/[0-9a-f]{64})(?:\.[^/]+)$/.exec(gcsObjectKey);
	return match?.[1] ?? gcsObjectKey;
}
