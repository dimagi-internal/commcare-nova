// @vitest-environment happy-dom

import { act, renderHook } from "@testing-library/react";
import { expect, test } from "vitest";
import type { AdminUserRow } from "@/lib/admin/types";
import { useUserTable } from "../user-table";

function user(
	name: string,
	email: string,
	lastActive: string,
	credits: number,
): AdminUserRow {
	return {
		id: crypto.randomUUID(),
		name,
		email,
		image: null,
		role: "user",
		created_at: "2025-01-01T00:00:00Z",
		last_active_at: lastActive,
		credits_remaining: credits,
		credits_used: 0,
		credits_used_lifetime: 0,
		app_count: 0,
		generations: 0,
		cost: 0,
		cost_lifetime: 0,
	};
}

test("admin users sort by latest activity, natural names, case-insensitive email and numeric credits", () => {
	const users = [
		user("User 10", "ava@team.test", "2025-02-01T00:00:00Z", 2),
		user("User 2", "Ben@team.test", "2025-01-01T00:00:00Z", 10),
		user("User 3", "zoe@other.test", "2025-03-01T00:00:00Z", 100),
	];
	const { result } = renderHook(() => useUserTable(users));
	const names = () =>
		result.current.table.getRowModel().rows.map((row) => row.original.name);

	expect(names()).toEqual(["User 3", "User 10", "User 2"]);
	act(() => result.current.table.getColumn("name")?.toggleSorting());
	expect(names()).toEqual(["User 2", "User 3", "User 10"]);
	act(() => result.current.table.getColumn("email")?.toggleSorting());
	expect(names()).toEqual(["User 10", "User 2", "User 3"]);
	act(() =>
		result.current.table.getColumn("credits_remaining")?.toggleSorting(),
	);
	expect(names()).toEqual(["User 3", "User 2", "User 10"]);
	act(() => result.current.setGlobalFilter("@team.test"));
	expect(names()).toEqual(["User 2", "User 10"]);
});
