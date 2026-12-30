import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("deny rule through a symlink with a not-yet-created nested target", () => {
	test("denies a deep missing path whose existing ancestor is a symlink into the denied tree", () => {
		const root = mkdtempSync(join(tmpdir(), "nk-deny-"));
		try {
			const cwd = join(root, "cwd");
			const secret = join(root, "secret");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(secret, { recursive: true });
			symlinkSync(secret, join(cwd, "leak"));

			const cfg: PermissionConfig = { deny: [`Edit(${secret}/**)`] } as PermissionConfig;
			// Two levels that do not exist yet: realpath(dirname) used to throw and
			// the deny rule was skipped ("ask" instead of "deny").
			const decision = checkPermission(
				"Edit",
				{
					file_path: join(cwd, "leak", "sub", "deep.txt"),
					old_string: "a",
					new_string: "b",
				},
				cfg,
				{ cwd } as PermissionContext,
			);
			expect(decision.behavior).toBe("deny");
			expect(decision.reason).toContain("Denied by rule");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
