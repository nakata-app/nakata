import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, test } from "bun:test";
import { CLI_HELP_TEXT, isTopLevelHelpRequest } from "./help.ts";

const repoRoot = process.cwd();
const env = {
	...process.env,
	PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
};

function runHelp(flag: "--help" | "-h") {
	return spawnSync(process.execPath, ["run", "bin/nakata.ts", flag], {
		cwd: repoRoot,
		env,
		encoding: "utf8",
		timeout: 5_000,
	});
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

test("top-level help preserves the exact output and exits successfully without engine setup", () => {
	expect(isTopLevelHelpRequest(["--help"])).toBe(true);
	expect(isTopLevelHelpRequest(["-h"])).toBe(true);
	for (const command of ["workbench", "login", "logout", "bot", "acp"]) {
		expect(isTopLevelHelpRequest([command, "--help"])).toBe(false);
	}
	expect(isTopLevelHelpRequest(["--wire-agent-bridge", "--help"])).toBe(false);
	expect(isTopLevelHelpRequest(["--version", "--help"])).toBe(false);

	for (const flag of ["--help", "-h"] as const) {
		const result = runHelp(flag);
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toBe(CLI_HELP_TEXT);
		expect(createHash("sha256").update(result.stdout ?? "").digest("hex")).toBe(
			"4add977eb3862f7fe688de9bee3992ae0048f2b847915ec59c776409f352c209",
		);
	}
});

test("top-level --help startup median remains below the 40 ms RSI budget", () => {
	const samples: number[] = [];
	for (let i = 0; i < 7; i++) {
		const start = performance.now();
		const result = runHelp("--help");
		samples.push(performance.now() - start);
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
	}
	expect(median(samples)).toBeLessThan(40);
});
