import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "./bash.ts";
import { checkPermission } from "../permission/engine.ts";
import { toolPreview } from "../tui2/shared/reducer.ts";
import type { ToolContext } from "./types.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Bash cwd parameter", () => {
	test("executes command in relative and absolute cwd without cd chaining", async () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-bash-cwd-"));
		tempDirs.push(root);
		const sub = join(root, "packages", "app");
		mkdirSync(sub, { recursive: true });

		const ctx: ToolContext = {
			cwd: root,
			env: { PATH: process.env.PATH ?? "" },
			readFileState: new Map(),
		};

		const rel = await bashTool.execute({ command: "pwd", cwd: "packages/app" }, ctx);
		expect(rel.isError).toBeFalsy();
		expect(realpathSync(rel.content.trim())).toBe(realpathSync(sub));

		const abs = await bashTool.execute({ command: "pwd", cwd: sub }, ctx);
		expect(abs.isError).toBeFalsy();
		expect(realpathSync(abs.content.trim())).toBe(realpathSync(sub));
	});

	test("returns clean errors for missing, file, or non-string cwd", async () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-bash-cwd-err-"));
		tempDirs.push(root);
		const filePath = join(root, "file.txt");
		writeFileSync(filePath, "hello");

		const ctx: ToolContext = {
			cwd: root,
			env: { PATH: process.env.PATH ?? "" },
			readFileState: new Map(),
		};

		const missing = await bashTool.execute({ command: "pwd", cwd: "nope" }, ctx);
		expect(missing.isError).toBe(true);
		expect(missing.content).toContain("does not exist");

		const notDir = await bashTool.execute({ command: "pwd", cwd: filePath }, ctx);
		expect(notDir.isError).toBe(true);
		expect(notDir.content).toContain("not a directory");

		const badType = await bashTool.execute({ command: "pwd", cwd: 123 }, ctx);
		expect(badType.isError).toBe(true);
		expect(badType.content).toContain("Invalid cwd");
	});

	test("toolPreview appends cwd only when provided", () => {
		expect(toolPreview("Bash", { command: "bun test" })).toBe("bun test");
		expect(toolPreview("Bash", { command: "bun test", cwd: "packages/web" })).toBe(
			"bun test (in packages/web)",
		);
	});

	test("permission engine does not auto-allow git in a different Bash cwd under narrow rules", () => {
		const decision = checkPermission(
			"Bash",
			{ command: "git status", cwd: "/tmp/other-repo" },
			{ mode: "default", allow: ["Bash(git:*)"] },
			{ cwd: "/workspace/repo" },
		);
		expect(decision.behavior).toBe("ask");

		const sameCwd = checkPermission(
			"Bash",
			{ command: "git status", cwd: "/workspace/repo" },
			{ mode: "default", allow: ["Bash(git:*)"] },
			{ cwd: "/workspace/repo" },
		);
		expect(sameCwd.behavior).toBe("allow");
	});
});
