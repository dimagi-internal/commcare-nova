/** A builder URL can identify an open case. Case IDs are arbitrary text,
 * including percent-encoded slashes and spaces (see location.ts). */
export function includesCaseAddress(value: unknown): boolean {
	return (
		typeof value === "string" &&
		value.includes("/cases/") &&
		/\/build\/[^/?#]+\/[^/?#]+\/cases\/[^/?#]/.test(value)
	);
}
