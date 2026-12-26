/**
 * Async server component for admin dashboard content.
 *
 * Separated from the admin page so it can be wrapped in a Suspense boundary.
 * The data fetch (all users + usage + app counts) happens here while the
 * page shell: header, title, renders and streams immediately.
 *
 * Stats and user table share a single Suspense boundary because they come from
 * the same `getAdminUsersWithStats()` call: splitting them would require either
 * duplicating the user fetch or restructuring the data layer.
 */
import { adminPageQueries } from "@/lib/db/admin";
import { formatCurrency } from "@/lib/utils/format";
import { StatCard } from "./stat-card";
import { UserTable } from "./user-table";

export async function AdminContent() {
	const queries = await adminPageQueries();
	const { users, stats } = await queries.users();

	return (
		<div className="space-y-8">
			<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
				<StatCard label="Total users" value={String(stats.totalUsers)} />
				<StatCard
					label="Requests"
					value={String(stats.totalGenerations)}
					subtitle="this month"
				/>
				{/* Credits are the primary fleet gate metric, so this card sits
				    ahead of the dollar spend in reading order. */}
				<StatCard
					label="Credits used"
					value={stats.totalCreditsConsumed.toLocaleString()}
					subtitle="this month"
				/>
				{/* Spend is the true dollar cost now, no longer the user-facing
				    gate: "Actual spend" disambiguates it from the credit metric. */}
				<StatCard
					label="Actual spend"
					value={formatCurrency(stats.totalSpend)}
					subtitle="this month"
				/>
			</div>

			<UserTable users={users} />
		</div>
	);
}
