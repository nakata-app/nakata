import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { bashTool, killLingeringShellGroups } from "./bash.ts";
import type { ToolContext } from "./types.ts";

const ctx = (): ToolContext => ({ cwd: "/tmp", env: process.env } as unknown as ToolContext);
const alive = (marker: string): boolean => {
	try {
		return execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim().length > 0;
	} catch {
		return false;
	}
};

test("a `cmd &` survivor of a finished Bash call is killed when the CLI is stopped", async () => {
	if (process.platform === "win32") return;
	const marker = `nk_linger_${process.pid}`;
	const result = await bashTool.execute(
		{ command: `sh -c 'sleep 30; echo ${marker}' > /dev/null 2>&1 &`, run_in_background: false },
		ctx(),
	);
	expect(result.isError).not.toBe(true);
	await new Promise((r) => setTimeout(r, 100));
	expect(alive(marker)).toBe(true);
	expect(killLingeringShellGroups()).toBe(1);
	await new Promise((r) => setTimeout(r, 200));
	expect(alive(marker)).toBe(false);
	// a plain command leaves nothing behind to kill
	await bashTool.execute({ command: "echo done", run_in_background: false }, ctx());
	expect(killLingeringShellGroups()).toBe(0);
});
