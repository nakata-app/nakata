// Swarm runtime integration test: 49 real logical workers through the
// Director loop with automatic re-task. Mock plugins and fixture text
// only. No discovery, no payloads, no network.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canWorkerMove } from "../../scratch/red-swarm/lifecycle.ts";
import { Director, type SwarmTaskSpec } from "./director.ts";
import { AuditTrail } from "./audit.ts";
import { TestEngine } from "./engine.ts";
import { snippetFixture } from "./fixtures.ts";
import { FindingsStore } from "./findings.ts";
import { PluginRegistry, type SecurityTestPlugin } from "./plugins.ts";
import type { RawHit } from "./types.ts";
import { WorkerStore } from "./worker-store.ts";

const REF = "runtime-fixture";

function hitFor(ruleId: string, title: string, who: string): RawHit {
	return {
		ruleId,
		title,
		summary: `${who} reports ${ruleId}`,
		path: REF,
		startLine: 1,
		evidence: "marker",
		remediation: "Mock remediation.",
		severity: "medium",
		confidence: "medium",
	};
}

function mockPlugin(id: string, marker: string, ruleId: string, title: string): SecurityTestPlugin {
	return {
		id,
		title: `Mock ${id}`,
		description: "Runtime-test-only static mock.",
		ruleIds: [ruleId],
		run: (ctx) => (ctx.fixture.content.includes(marker) ? [hitFor(ruleId, title, id)] : []),
	};
}

const agentId = (n: number): string => `Agent ${String(n).padStart(2, "0")}`;

describe("swarm runtime", () => {
	test("49 workers, director loop, automatic re-task, persisted state", async () => {
		const plugins = new PluginRegistry();
		plugins.register(mockPlugin("mock-alpha", "VULN", "MOCK-001", "Mock finding"));
		plugins.register(mockPlugin("mock-beta", "VULN", "MOCK-001", "Mock finding"));
		plugins.register(mockPlugin("mock-solo", "SOLO", "MOCK-002", "Solo finding"));
		plugins.register(mockPlugin("mock-solo2", "SOLO", "MOCK-002", "Solo finding"));
		plugins.register(mockPlugin("mock-lonely", "LONELY", "MOCK-003", "Lonely finding"));
		plugins.register(mockPlugin("mock-quiet", "NEVER_PRESENT", "MOCK-000", "Quiet"));

		const dir = mkdtempSync(join(tmpdir(), "swarm-run-"));
		try {
			const raw = readFileSync(
				join(import.meta.dir, "../../scratch/red-swarm/registry.json"),
				"utf8",
			);
			const workers = WorkerStore.fromRegistry(JSON.parse(raw) as never);
			expect(workers.size).toBe(49);

			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const engine = new TestEngine(plugins, audit);
			const director = new Director(engine, audit, "swarm-rt-1");

			const vuln = snippetFixture(REF, "VULN marker");
			const solo = snippetFixture(REF, "SOLO marker");
			const lonely = snippetFixture(REF, "LONELY marker");
			const clean = snippetFixture(REF, "nothing here");
			const specs: SwarmTaskSpec[] = [];
			for (let n = 1; n <= 49; n++) {
				if (n <= 10) specs.push({ agentId: agentId(n), pluginId: "mock-alpha", fixture: vuln });
				else if (n <= 20) specs.push({ agentId: agentId(n), pluginId: "mock-beta", fixture: vuln });
				else if (n <= 24) specs.push({ agentId: agentId(n), pluginId: "mock-solo", fixture: solo });
				else if (n === 25) specs.push({ agentId: agentId(n), pluginId: "mock-lonely", fixture: lonely });
				else specs.push({ agentId: agentId(n), pluginId: "mock-quiet", fixture: clean });
			}

			const runDir = join(dir, "run");
			const result = await director.runSwarm(workers, specs, runDir, {
				concurrency: 5,
				maxRetasks: 2,
				verifyPlugins: { "MOCK-002": ["mock-solo2"] },
			});

			// Automatic re-task happened (round 1 leaves MOCK-002 single-sourced).
			expect(result.rounds.length).toBeGreaterThanOrEqual(2);
			expect(result.rounds[0].retasked).toBeGreaterThanOrEqual(1);
			expect(director.currentState).toBe("DONE");

			// Aggregation: 3 findings, 2 confirmed, lonely stays unconfirmed.
			expect(result.store.size).toBe(3);
			expect(result.confirmed.length).toBe(2);
			const byRule = new Map(result.store.all().map((f) => [f.ruleId, f]));
			expect(byRule.get("MOCK-001")?.confirmed).toBe(true);
			expect(byRule.get("MOCK-002")?.confirmed).toBe(true);
			expect(byRule.get("MOCK-002")?.confirmedBy.sort()).toEqual(["mock-solo", "mock-solo2"]);
			expect(byRule.get("MOCK-003")?.confirmed).toBe(false);

			// Every worker settled; at least one went through RE-TASKED.
			expect(result.workers.length).toBe(49);
			for (const w of result.workers) {
				expect(["MERGED", "DROPPED"]).toContain(w.state);
				for (let i = 1; i < w.history.length; i++) {
					expect(canWorkerMove(w.history[i - 1].to, w.history[i].to)).toBe(true);
				}
			}
			expect(result.workers.some((w) => w.history.some((h) => h.to === "RE-TASKED"))).toBe(true);

			// No starvation: every worker attempted at least once.
			for (const w of result.workers) expect(w.attempts).toBeGreaterThanOrEqual(1);

			// No duplicate assignment: every assigned taskId is unique and
			// round-1 covers all 49 workers exactly once.
			const trail = readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").map(
				(line) => JSON.parse(line) as { actor: string; event: string; detail?: { taskId?: string } },
			);
			const assigned = trail.filter((e) => e.event === "task:assigned");
			const taskIds = assigned.map((e) => e.detail?.taskId ?? "");
			expect(new Set(taskIds).size).toBe(taskIds.length);
			expect(assigned.length).toBe(result.rounds.reduce((n, r) => n + r.assignments, 0));

			// SYNTHESIZE gate: exactly once, last, never followed by ASSIGN.
			const state = Director.readRunState(runDir);
			const log = (state as { director: string; rounds: unknown; log?: string[] }).log ?? [];
			const directorLog: string[] = Array.isArray(log) ? log : [];
			expect(directorLog.filter((s) => s === "SYNTHESIZE").length).toBe(1);
			expect(directorLog.slice(-2)).toEqual(["SYNTHESIZE", "DONE"]);
			expect(directorLog.slice(directorLog.indexOf("SYNTHESIZE"))).toEqual(["SYNTHESIZE", "DONE"]);

			// Persisted state round-trips from disk and matches memory exactly.
			const reloaded = WorkerStore.load(join(runDir, "workers.json"));
			expect(reloaded.size).toBe(49);
			expect(reloaded.snapshot()).toEqual(result.workers);
			const findings = FindingsStore.load(join(runDir, "findings.json"));
			expect(findings.size).toBe(3);
			const runState = Director.readRunState(runDir);
			expect(runState.director).toBe("DONE");
			expect(runState.rounds.length).toBe(result.rounds.length);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("re-task is bounded and a failed worker does not kill the run", async () => {
		const plugins = new PluginRegistry();
		plugins.register(mockPlugin("mock-odd", "ODD", "MOCK-009", "Odd finding"));
		plugins.register(mockPlugin("mock-vrf-a", "ODD", "MOCK-009", "Odd finding variant A"));
		plugins.register(mockPlugin("mock-vrf-b", "ODD", "MOCK-009", "Odd finding variant B"));
		plugins.register(mockPlugin("mock-quiet", "NEVER_PRESENT", "MOCK-000", "Quiet"));

		const dir = mkdtempSync(join(tmpdir(), "swarm-run-"));
		try {
			const raw = readFileSync(
				join(import.meta.dir, "../../scratch/red-swarm/registry.json"),
				"utf8",
			);
			const workers = WorkerStore.fromRegistry(JSON.parse(raw) as never);
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const engine = new TestEngine(plugins, audit);
			const director = new Director(engine, audit, "swarm-rt-2");

			// NOTE: mock verifiers report the same rule at the same location
			// shape on purpose would confirm; here each verifier is given a
			// fixture WITHOUT its marker so it reports nothing: the original
			// fingerprint can never gain a second source.
			const odd = snippetFixture(REF, "ODD marker");
			const clean = snippetFixture(REF, "nothing here");
			const specs: SwarmTaskSpec[] = [
				{ agentId: "Agent 01", pluginId: "mock-odd", fixture: odd },
				{ agentId: "Agent 02", pluginId: "no-such-plugin", fixture: odd },
				{ agentId: "Agent 03", pluginId: "mock-quiet", fixture: clean },
				{ agentId: "Agent 04", pluginId: "mock-quiet", fixture: clean },
				{ agentId: "Agent 05", pluginId: "mock-quiet", fixture: clean },
				{ agentId: "Agent 06", pluginId: "mock-quiet", fixture: clean },
			];
			const result = await director.runSwarm(workers, specs, join(dir, "run"), {
				concurrency: 2,
				maxRetasks: 1,
				verifyPlugins: { "MOCK-009": ["mock-vrf-a", "mock-vrf-b"] },
			});

			// Failure recovery: unknown plugin drops its worker, run continues.
			expect(workers.get("Agent 02").state).toBe("DROPPED");
			expect(director.currentState).toBe("DONE");

			// Bounded re-task: exactly one re-task round despite two verifiers.
			const retaskedTotal = result.rounds.reduce((n, r) => n + r.retasked, 0);
			expect(retaskedTotal).toBe(1);
			expect(result.rounds.length).toBe(2);

			// MOCK-009 never confirmed: the verifier reports a different
			// fingerprint, the cap blocks a second re-task.
			expect(result.store.size).toBe(2);
			expect(result.confirmed.length).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
