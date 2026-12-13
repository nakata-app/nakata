// Swarm orchestration integration test: 49 logical workers + Director.
// No real security testing, no discovery. Fixture text and mock plugins only.
// Verifies: registry shape, wave routing, worker/director lifecycles,
// result aggregation, cross-validation, conflict detection, re-task flow.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WAVES, waveOf } from "../../scratch/red-swarm/scheduler.ts";
import { canDirectorMove, canWorkerMove } from "../../scratch/red-swarm/lifecycle.ts";
import {
	dedupFindings,
	detectConflicts,
	isConfirmed,
} from "../../scratch/red-swarm/collector.ts";
import type { SwarmTask } from "../../scratch/red-swarm/types.ts";
import { runDirectorWave } from "./agent-interface.ts";
import { AuditTrail } from "./audit.ts";
import { TestEngine } from "./engine.ts";
import { snippetFixture } from "./fixtures.ts";
import { PluginRegistry, type SecurityTestPlugin } from "./plugins.ts";
import type { RawHit } from "./types.ts";

const REF = "wave-fixture";

function mockHit(summary: string): RawHit {
	return {
		ruleId: "MOCK-001",
		title: "Mock finding",
		summary,
		path: REF,
		startLine: 1,
		evidence: "VULN",
		remediation: "Mock remediation.",
		severity: "medium",
		confidence: "medium",
	};
}

function mockPlugin(id: string, marker: string, ruleId = "MOCK-001"): SecurityTestPlugin {
	return {
		id,
		title: `Mock ${id}`,
		description: "Test-only static mock.",
		ruleIds: [ruleId],
		run: (ctx) => {
			if (!ctx.fixture.content.includes(marker)) return [];
			if (ruleId === "MOCK-002") {
				return [{ ...mockHit(id), ruleId, title: "Solo finding" }];
			}
			return [mockHit(id)];
		},
	};
}

function setup() {
	const plugins = new PluginRegistry();
	plugins.register(mockPlugin("mock-alpha", "VULN"));
	plugins.register(mockPlugin("mock-beta", "VULN"));
	plugins.register(mockPlugin("mock-solo", "SOLO", "MOCK-002"));
	plugins.register(mockPlugin("mock-quiet", "NEVER_PRESENT"));
	const dir = mkdtempSync(join(tmpdir(), "swarm-"));
	const audit = new AuditTrail(join(dir, "audit.jsonl"));
	const engine = new TestEngine(plugins, audit);
	return { engine, audit, dir };
}

const agentId = (n: number): string => `Agent ${String(n).padStart(2, "0")}`;

describe("worker registry", () => {
	test("director idle, 49 workers pending with expected dimensions", () => {
		const raw = readFileSync(join(import.meta.dir, "../../scratch/red-swarm/registry.json"), "utf8");
		const registry = JSON.parse(raw) as {
			director: { id: string; state: string };
			workers: { id: string; dimension: string; state: string }[];
		};
		expect(registry.director).toEqual({ id: "Director", state: "IDLE" });
		expect(registry.workers.length).toBe(49);
		const ids = registry.workers.map((w) => w.id);
		expect(new Set(ids).size).toBe(49);
		for (let n = 1; n <= 49; n++) expect(ids).toContain(agentId(n));
		expect(registry.workers.every((w) => w.state === "PENDING")).toBe(true);
		const count = (dimension: string): number =>
			registry.workers.filter((w) => w.dimension === dimension).length;
		expect(count("recon")).toBe(10);
		expect(count("web-api")).toBe(8);
		expect(count("auth")).toBe(6);
		expect(count("injection-surface")).toBe(6);
		expect(count("priv-boundary")).toBe(5);
		expect(count("misconfig")).toBe(5);
		expect(count("dependency")).toBe(4);
		expect(count("validation")).toBe(3);
		expect(count("adversarial")).toBe(2);
	});
});

describe("task routing", () => {
	test("10 waves, max 5 concurrent, 49 unique workers", () => {
		expect(WAVES.length).toBe(10);
		const all = WAVES.flat();
		expect(all.length).toBe(49);
		expect(new Set(all).size).toBe(49);
		for (const wave of WAVES) expect(wave.length).toBeLessThanOrEqual(5);
		expect(waveOf("Agent 01")).toBe(1);
		expect(waveOf("Agent 49")).toBe(10);
		for (let n = 1; n <= 49; n++) expect(all).toContain(agentId(n));
	});
});

describe("lifecycles", () => {
	test("worker happy path and re-task branch", () => {
		const path = ["PENDING", "ASSIGNED", "RUNNING", "REPORTED", "VERIFYING", "MERGED"] as const;
		for (let i = 0; i < path.length - 1; i++) {
			expect(canWorkerMove(path[i], path[i + 1])).toBe(true);
		}
		expect(canWorkerMove("VERIFYING", "RE-TASKED")).toBe(true);
		expect(canWorkerMove("RE-TASKED", "ASSIGNED")).toBe(true);
		expect(canWorkerMove("PENDING", "REPORTED")).toBe(false);
		expect(canWorkerMove("MERGED", "ASSIGNED")).toBe(false);
		expect(canWorkerMove("RUNNING", "MERGED")).toBe(false);
	});

	test("director chain with re-task loop", () => {
		const path = [
			"IDLE",
			"DECOMPOSE",
			"ASSIGN",
			"COLLECT",
			"CROSS_CHECK",
			"RE_TASK",
			"ASSIGN",
			"COLLECT",
			"CROSS_CHECK",
			"SYNTHESIZE",
			"DONE",
		] as const;
		for (let i = 0; i < path.length - 1; i++) {
			expect(canDirectorMove(path[i], path[i + 1])).toBe(true);
		}
		expect(canDirectorMove("IDLE", "SYNTHESIZE")).toBe(false);
		expect(canDirectorMove("DONE", "ASSIGN")).toBe(false);
	});
});

describe("collector", () => {
	function swarmTask(workerId: string, findings: string[]): SwarmTask {
		return {
			taskId: `T-${workerId}`,
			workerId,
			wave: 1,
			dimension: "recon",
			brief: "mock",
			state: "REPORTED",
			result: {
				workerId,
				taskId: `T-${workerId}`,
				status: "REPORTED",
				findings,
				evidence: [{ kind: "file", ref: "mock.ts:1" }],
				confidence: "high",
			},
		};
	}

	test("dedup merges identical findings", () => {
		const tasks = [swarmTask("Agent 01", ["X"]), swarmTask("Agent 02", ["x "])];
		expect(dedupFindings(tasks)).toEqual(["X"]);
	});

	test("confirmation needs two independent sources", () => {
		const single = [swarmTask("Agent 01", ["X"])];
		const double = [...single, swarmTask("Agent 02", ["X"])];
		expect(isConfirmed("X", single)).toBe(false);
		expect(isConfirmed("X", double)).toBe(true);
	});

	test("conflicting claims on one topic are detected", () => {
		const tasks = [
			swarmTask("Agent 01", ["auth: token in env"]),
			swarmTask("Agent 02", ["auth: token in code"]),
		];
		const conflicts = detectConflicts(tasks);
		expect(conflicts.length).toBe(1);
		expect(conflicts[0].topic).toBe("auth");
	});
});

describe("49-worker director wave", () => {
	test("routing, aggregation, cross-validation over mock tasks", async () => {
		const { engine, audit, dir } = setup();
		try {
			const vuln = snippetFixture(REF, "VULN marker here");
			const solo = snippetFixture(REF, "SOLO marker here");
			const clean = snippetFixture(REF, "nothing interesting");
			const assignments = [];
			for (let n = 1; n <= 49; n++) {
				if (n <= 10) assignments.push({ agentId: agentId(n), pluginId: "mock-alpha", fixture: vuln });
				else if (n <= 20) assignments.push({ agentId: agentId(n), pluginId: "mock-beta", fixture: vuln });
				else if (n <= 25) assignments.push({ agentId: agentId(n), pluginId: "mock-solo", fixture: solo });
				else assignments.push({ agentId: agentId(n), pluginId: "mock-quiet", fixture: clean });
			}
			const wave = await runDirectorWave(engine, audit, "swarm-int-1", assignments, {
				concurrency: 5,
			});
			// Routing: every worker reported exactly once.
			expect(wave.results.length).toBe(49);
			expect(new Set(wave.results.map((r) => r.agentId)).size).toBe(49);
			expect(wave.results.every((r) => r.error === undefined)).toBe(true);
			// Aggregation: dedup to 2 findings (MOCK-001 + MOCK-002).
			expect(wave.store.size).toBe(2);
			// Cross-validation: two sources confirm MOCK-001, solo stays unconfirmed.
			expect(wave.confirmed.length).toBe(1);
			expect(wave.confirmed[0].ruleId).toBe("MOCK-001");
			expect(wave.confirmed[0].confirmedBy.sort()).toEqual(["mock-alpha", "mock-beta"]);
			const soloFinding = wave.store.all().find((f) => f.ruleId === "MOCK-002");
			expect(soloFinding?.confirmed).toBe(false);
			// Audit trail recorded assign and collect.
			const trail = readFileSync(join(dir, "audit.jsonl"), "utf8");
			expect(trail).toContain("wave:assign");
			expect(trail).toContain("wave:collected");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
