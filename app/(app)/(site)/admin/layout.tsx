/**
 * Admin layout: admin gate for the entire /admin/* tree.
 *
 * Check the shell on entry. Each streamed read also checks access, since
 * a navigation within /admin can reuse this layout.
 */
import { adminPageQueries } from "@/lib/db/admin";

export default async function AdminLayout({
	children,
}: {
	children: React.ReactNode;
}) {
	await adminPageQueries();
	return children;
}
