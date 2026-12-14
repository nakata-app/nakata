import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectTestFiles,
	runCommand,
	runSuites,
	type SuiteResult,
} from "./test-runner.ts";

describe("smoke test runner", () => {
	test("runs suites with bounded concurrency and reports each completion", async () => {
		let active = 0;
		let maxActive = 0;
		const completed: string[] = [];

		const results = await runSuites(["a.ts", "b.ts", "c.ts"], {
			concurrency: 2,
			runSuite: async (suite): Promise<SuiteResult> => {
				active++;
				maxActive = Math.max(maxActive, active);
				await Bun.sleep(suite === "a.ts" ? 20 : 5);
				active--;
				return {
					suite,
					ok: true,
					output: "",
					summary: "ok",
					timedOut: false,
					durationMs: 1,
				};
			},
			onResult: (result) => completed.push(result.suite),
		});

		expect(maxActive).toBe(2);
		expect(completed).toHaveLength(3);
		expect(results.map((result) => result.suite)).toEqual([
			"a.ts",
			"b.ts",
			"c.ts",
		]);
	});

	test("terminates a suite that exceeds its deadline", async () => {
		const result = await runCommand(
			[process.execPath, "-e", "await Bun.sleep(500)"],
			{ timeoutMs: 25 },
		);

		expect(result.ok).toBe(false);
		expect(result.timedOut).toBe(true);
		expect(result.durationMs).toBeLessThan(500);
	});

	test("timeout kills a stopped suite process group even when a descendant owns its pipes", async () => {
		if (process.platform === "win32") return;
		const script = [
			'import { spawn } from "node:child_process";',
			'const child = spawn(process.execPath, ["-e", "await Bun.sleep(10000)"], { stdio: ["ignore", "inherit", "inherit"] });',
			'process.stdout.write("spawned:" + child.pid + "\\n");',
			'process.kill(process.pid, "SIGSTOP");',
			'await Bun.sleep(10000);',
		].join("\n");
		const started = performance.now();
		const result = await runCommand([process.execPath, "-e", script], {
			timeoutMs: 100,
		});
		expect(result.ok).toBe(false);
		expect(result.timedOut).toBe(true);
		expect(result.output).toContain("spawned:");
		expect(performance.now() - started).toBeLessThan(1500);
	});

	test("runs timing-sensitive suites alone after the parallel phase", async () => {
		const active = new Set<string>();
		let serialOverlapped = false;

		await runSuites(["fast-a", "timing", "fast-b"], {
			concurrency: 2,
			serialSuites: new Set(["timing"]),
			runSuite: async (suite): Promise<SuiteResult> => {
				active.add(suite);
				if (suite === "timing" && active.size !== 1) serialOverlapped = true;
				await Bun.sleep(5);
				active.delete(suite);
				return {
					suite,
					ok: true,
					output: "",
					summary: "ok",
					timedOut: false,
					durationMs: 5,
				};
			},
		});

		expect(serialOverlapped).toBe(false);
	});

	test("collects only test files beneath the exact source root", () => {
		const root = mkdtempSync(join(tmpdir(), "svelka-test-files-"));
		const source = join(root, "src");
		mkdirSync(join(source, "nested"), { recursive: true });
		mkdirSync(join(root, "staging", "copy", "src"), { recursive: true });
		writeFileSync(join(source, "root.test.ts"), "");
		writeFileSync(join(source, "nested", "child.test.tsx"), "");
		writeFileSync(join(source, "nested", "not-a-test.ts"), "");
		writeFileSync(join(root, "staging", "copy", "src", "foreign.test.ts"), "");

		try {
			expect(collectTestFiles(source)).toEqual([
				join(source, "nested", "child.test.tsx"),
				join(source, "root.test.ts"),
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
