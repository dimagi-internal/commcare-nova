/**
 * Project role → app-capability matrix. Locks the authorization semantics the
 * resolver (`lib/db/appAccess.ts`) depends on: viewer read-only, editor edits,
 * admin/owner full, the Better-Auth default `member` aliased to read-only, and
 * an unknown role granting nothing. Pure (no DB) — exercises the AC roles
 * directly via `roleAllowsApp`.
 */

import { describe, expect, it } from "vitest";
import {
	highestProjectRole,
	roleAllowsApp,
	roleCanManageProject,
	roleIsOwner,
} from "../projectRoles";

describe("roleAllowsApp", () => {
	it("viewer is read-only", () => {
		expect(roleAllowsApp("viewer", "view")).toBe(true);
		expect(roleAllowsApp("viewer", "edit")).toBe(false);
		expect(roleAllowsApp("viewer", "delete")).toBe(false);
	});

	it("editor can view + edit but not delete", () => {
		expect(roleAllowsApp("editor", "view")).toBe(true);
		expect(roleAllowsApp("editor", "edit")).toBe(true);
		expect(roleAllowsApp("editor", "delete")).toBe(false);
	});

	it("admin and owner have full app capability", () => {
		for (const role of ["admin", "owner"]) {
			expect(roleAllowsApp(role, "view")).toBe(true);
			expect(roleAllowsApp(role, "edit")).toBe(true);
			expect(roleAllowsApp(role, "delete")).toBe(true);
		}
	});

	it("the Better-Auth default 'member' role is read-only (safety net)", () => {
		expect(roleAllowsApp("member", "view")).toBe(true);
		expect(roleAllowsApp("member", "edit")).toBe(false);
	});

	it("an unknown role grants nothing", () => {
		expect(roleAllowsApp("bogus", "view")).toBe(false);
		expect(roleAllowsApp("constructor", "view")).toBe(false);
		expect(roleAllowsApp("__proto__,toString", "delete")).toBe(false);
		expect(roleAllowsApp("", "view")).toBe(false);
	});

	it("comma-joined roles take the most-permissive grant", () => {
		expect(roleAllowsApp("viewer,editor", "edit")).toBe(true);
		expect(roleAllowsApp("viewer, editor ", "edit")).toBe(true);
		expect(roleAllowsApp("viewer, owner ", "delete")).toBe(true);
		expect(roleAllowsApp("viewer,bogus", "edit")).toBe(false);
	});
});

it.each([
	["owner", true, true],
	["admin", true, false],
	["editor", false, false],
	["viewer", false, false],
	["member", false, false],
	["", false, false],
	["bogus", false, false],
	["viewer,owner", true, true],
	["viewer, owner ", true, true],
	["viewer, owner-extra", false, false],
	["admin, owner", true, true],
	["editor,admin", true, false],
] as const)(
	"membership role %s preserves management and ownership distinctions",
	(role, management, ownership) => {
		expect(roleCanManageProject(role)).toBe(management);
		expect(roleIsOwner(role)).toBe(ownership);
	},
);

it.each([
	["viewer, admin", "admin"],
	["admin, owner ", "owner"],
	[" editor ,viewer", "editor"],
	["member", "viewer"],
	["viewer, owner-extra", "viewer"],
] as const)("shows the highest recognized role for %s", (stored, visible) => {
	expect(highestProjectRole(stored)).toBe(visible);
});
