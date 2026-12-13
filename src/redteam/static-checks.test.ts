// Built-in static check tests: run through the real engine to prove
// registry -> execution -> evidence works with production plugins.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import { TestEngine } from "./engine.ts";
import { snippetFixture } from "./fixtures.ts";
import { PluginRegistry } from "./plugins.ts";
import { DangerousFlagCheck, StaleDependencyCheck } from "./static-checks.ts";

describe("static checks", () => {
	test("dangerous flag reported with line evidence", async () => {
		const plugins = new PluginRegistry();
		plugins.register(DangerousFlagCheck);
		const dir = mkdtempSync(join(tmpdir(), "static-"));
		try {
			const engine = new TestEngine(plugins, new AuditTrail(join(dir, "audit.jsonl")));
			const report = await engine.run(
				"sc-1",
				snippetFixture("flags.ts", `run("--lean");\nrun("--dangerously-skip-permissions");\n`),
				["static-dangerous-flag"],
			);
			expect(report.findings.length).toBe(1);
			expect(report.findings[0].ruleId).toBe("RT-SC-001");
			expect(report.findings[0].evidence).toContain("--dangerously-skip-permissions");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("stale highlight.js pin reported", async () => {
		const plugins = new PluginRegistry();
		plugins.register(StaleDependencyCheck);
		const dir = mkdtempSync(join(tmpdir(), "static-"));
		try {
			const engine = new TestEngine(plugins, new AuditTrail(join(dir, "audit.jsonl")));
			const report = await engine.run(
				"sc-2",
				snippetFixture("package.json", `{\n  "highlight.js": "10.7.3"\n}\n`),
				["static-stale-dep"],
			);
			expect(report.findings.length).toBe(1);
			expect(report.findings[0].ruleId).toBe("RT-SC-002");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("clean manifest yields nothing", async () => {
		const plugins = new PluginRegistry();
		plugins.register(StaleDependencyCheck);
		const dir = mkdtempSync(join(tmpdir(), "static-"));
		try {
			const engine = new TestEngine(plugins, new AuditTrail(join(dir, "audit.jsonl")));
			const report = await engine.run(
				"sc-3",
				snippetFixture("package.json", `{\n  "highlight.js": "^11.9.0"\n}\n`),
				["static-stale-dep"],
			);
			expect(report.findings).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
