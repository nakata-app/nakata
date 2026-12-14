import { describe, expect, test } from "bun:test";
import { checkPermission } from "./engine.ts";
import type { PermissionConfig, PermissionContext } from "./types.ts";

const ctx: PermissionContext = {
	cwd: "/tmp",
};
const config = (mode: PermissionConfig["mode"]): PermissionConfig => ({ mode });

const inputFor = (toolName: string): Record<string, unknown> =>
	toolName === "Bash"
		? { command: "touch /tmp/blocked" }
		: { file_path: "/tmp/blocked", content: "x" };

describe("permission plan mode", () => {
	test("hard-denies mutation tools instead of asking", () => {
		for (const tool of ["Write", "Edit", "MultiEdit", "Bash"]) {
			const decision = checkPermission(tool, inputFor(tool), config("plan"), ctx);
			expect(decision.behavior).toBe("deny");
			expect(decision.reason).toContain("plan mode");
		}
	});

	test("allows read-only tools", () => {
		for (const tool of ["Read", "Glob", "Grep", "LS"]) {
			const decision = checkPermission(tool, inputFor(tool), config("plan"), ctx);
			expect(decision.behavior).toBe("allow");
		}
	});
});
