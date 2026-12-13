import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { improveCommand } from "./improve.ts";
import type { CommandContext } from "../types.ts";

function context(cwd: string): CommandContext {
	return {
		cwd,
		sessionId: "test",
		sessionPath: join(cwd, "session.jsonl"),
		model: "test-model",
		settings: {},
		toolNames: [],
		commands: [],
	};
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

describe("/improve safety checks", () => {
	test("rejects a missing improvement goal before repository checks", async () => {
		const result = await improveCommand.execute(
			{ args: [], raw: "/improve" },
			context(tmpdir()),
		);

		expect(result.isError).toBe(true);
		expect(result.content).toBe("Usage: /improve <concrete improvement goal>");
	});

	test("refuses a dirty main checkout without creating a backup", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "svelka-improve-test-"));
		try {
			git(cwd, ["init"]);
			git(cwd, ["config", "user.email", "test@example.com"]);
			git(cwd, ["config", "user.name", "Nakata Test"]);
			const tracked = join(cwd, "tracked.txt");
			writeFileSync(tracked, "clean\n");
			git(cwd, ["add", "tracked.txt"]);
			git(cwd, ["commit", "-m", "initial"]);
			writeFileSync(tracked, "dirty\n");

			const result = await improveCommand.execute(
				{ args: ["add", "a", "test"], raw: "/improve add a test" },
				context(cwd),
			);

			expect(result.isError).toBe(true);
			expect(result.content).toContain("main checkout is dirty");
			expect(result.content).toContain("no files were changed");
			expect(readFileSync(tracked, "utf8")).toBe("dirty\n");
			expect(git(cwd, ["status", "--porcelain"]).trim()).toContain(
				"M tracked.txt",
			);
			expect(
				git(cwd, ["branch", "--list", "backup/self-improve-*"]).trim(),
			).toBe("");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
