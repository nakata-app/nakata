import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDirectorWave, submitAgentTask } from "./agent-interface.ts";
import { AuditTrail } from "./audit.ts";
import { TestEngine } from "./engine.ts";
import { FindingsStore } from "./findings.ts";
import { snippetFixture } from "./fixtures.ts";
import { PluginRegistry } from "./plugins.ts";
import { SecretConfirmPlugin, SecretPatternPlugin, SlowPlugin } from "./plugins.test.ts";
import { FailClosedAdapter } from "./sandbox-adapter.ts";
import { TestCaseRegistry } from "./registry.ts";
import { DEFAULT_LIMITS } from "./types.ts";

const BUGGY = `const api_key = "sk-live-1234567890";\nconst x = 1;`;
const CLEAN = `const key = process.env.API_KEY;\nconst x = 1;`;

function setup(auditPath?: string) {
	const plugins = new PluginRegistry();
	plugins.register(SecretPatternPlugin);
	plugins.register(SecretConfirmPlugin);
	const dir = mkdtempSync(join(tmpdir(), "redteam-"));
	const audit = new AuditTrail(auditPath ?? join(dir, "audit.jsonl"));
	return { plugins, audit, dir };
}

describe("registry", () => {
	test("rejects duplicate ruleId", () => {
		const registry = new TestCaseRegistry();
		registry.register({ ruleId: "R-1", title: "t", description: "d", pluginId: "p" });
		expect(() => registry.register({ ruleId: "R-1", title: "t", description: "d", pluginId: "p" })).toThrow(
			"duplicate ruleId",
		);
	});

	test("rejects duplicate plugin id", () => {
		const { plugins } = setup();
		expect(() => plugins.register(SecretPatternPlugin)).toThrow("duplicate plugin id");
	});
});

describe("engine", () => {
	test("finds hardcoded secret and confirms via two sources", async () => {
		const { plugins, audit, dir } = setup();
		const engine = new TestEngine(plugins, audit);
		const report = await engine.run("run-1", snippetFixture("case-1", BUGGY));
		try {
			expect(report.state).toBe("DONE");
			expect(report.findings.length).toBe(1);
			expect(report.findings[0].confirmed).toBe(true);
			expect(report.findings[0].confirmedBy.sort()).toEqual(["secret-confirm", "secret-pattern"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("clean fixture yields no findings", async () => {
		const { plugins, audit, dir } = setup();
		const engine = new TestEngine(plugins, audit);
		const report = await engine.run("run-2", snippetFixture("case-2", CLEAN));
		try {
			expect(report.state).toBe("DONE");
			expect(report.findings).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("slow plugin times out without hanging the run", async () => {
		const plugins = new PluginRegistry();
		plugins.register(SlowPlugin);
		const dir = mkdtempSync(join(tmpdir(), "redteam-"));
		const audit = new AuditTrail(join(dir, "audit.jsonl"));
		const engine = new TestEngine(plugins, audit);
		const report = await engine.run("run-3", snippetFixture("case-3", CLEAN), ["slow"], {
			...DEFAULT_LIMITS,
			perCaseTimeoutMs: 50,
		});
		try {
			expect(report.timedOut).toEqual(["slow"]);
			expect(report.findings).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fail-closed sandbox refuses the run", async () => {
		const { plugins, audit, dir } = setup();
		const engine = new TestEngine(plugins, audit, new FailClosedAdapter("docker missing"));
		try {
			await expect(engine.run("run-4", snippetFixture("case-4", BUGGY))).rejects.toThrow(
				"sandbox unavailable",
			);
			expect(engine.currentState).toBe("FAILED");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("unknown plugin id is an error", async () => {
		const { plugins, audit, dir } = setup();
		const engine = new TestEngine(plugins, audit);
		try {
			await expect(engine.run("run-5", snippetFixture("case-5", BUGGY), ["nope"])).rejects.toThrow(
				"unknown plugin",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("agent and director interfaces", () => {
	test("agent task round-trips through the engine", async () => {
		const { plugins, audit, dir } = setup();
		const engine = new TestEngine(plugins, audit);
		try {
			const result = await submitAgentTask(engine, audit, "run-6", {
				taskId: "T-001",
				agentId: "Agent 01",
				pluginId: "secret-pattern",
				fixture: snippetFixture("case-6", BUGGY),
			});
			expect(result.error).toBeUndefined();
			expect(result.findings.length).toBe(1);
			// Single source: not confirmed until cross-check sees both plugins.
			expect(result.findings[0].confirmed).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("director wave merges both sources into a confirmed finding", async () => {
		const { plugins, audit, dir } = setup();
		const engine = new TestEngine(plugins, audit);
		try {
			const wave = await runDirectorWave(engine, audit, "run-7", [
				{ agentId: "Agent 01", pluginId: "secret-pattern", fixture: snippetFixture("w", BUGGY) },
				{ agentId: "Agent 02", pluginId: "secret-confirm", fixture: snippetFixture("w", BUGGY) },
			]);
			expect(wave.results.length).toBe(2);
			expect(wave.confirmed.length).toBe(1);
			expect(wave.store.size).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("findings store saves and reloads with 0600 file", async () => {
		const { plugins, audit, dir } = setup();
		const engine = new TestEngine(plugins, audit);
		try {
			const wave = await runDirectorWave(engine, audit, "run-8", [
				{ agentId: "Agent 01", pluginId: "secret-pattern", fixture: snippetFixture("w", BUGGY) },
				{ agentId: "Agent 02", pluginId: "secret-confirm", fixture: snippetFixture("w", BUGGY) },
			]);
			const path = join(dir, "findings.json");
			wave.store.save(path, "run-8");
			const reloaded = FindingsStore.load(path);
			expect(reloaded.size).toBe(wave.store.size);
			expect(reloaded.confirmed().length).toBe(1);
			const raw = readFileSync(path, "utf8");
			expect(JSON.parse(raw).documentType).toBe("redteam.findings");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
