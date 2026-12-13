// Attack execution integration tests: lifecycle, classification,
// retries, rollback, evidence, verification, 49-worker orchestration.
// Fixture text and mock techniques only.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAttackPipeline } from "./attack-graph.ts";
import { AuditTrail } from "./audit.ts";
import { snippetFixture } from "./fixtures.ts";
import { FindingsStore } from "./findings.ts";
import { canaryPayload } from "./payload.ts";
import { TechniqueRegistry, type AttackTechnique } from "./technique.ts";
import { runTechnique, runTechniqueWave } from "./technique-runner.ts";
import type { RawHit } from "./types.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import { WorkerStore } from "./worker-store.ts";

const REF = "attack-fixture";
const rolledBack: string[] = [];

function hit(ruleId: string, title: string, path: string, line: number, who: string): RawHit {
	return {
		ruleId,
		title,
		summary: `${who} reports ${ruleId}`,
		path,
		startLine: line,
		evidence: "marker",
		remediation: "Mock remediation.",
		severity: "medium",
		confidence: "medium",
	};
}

function technique(
	id: string,
	marker: string,
	ruleId: string,
	title: string,
	opts: { failTimes?: number; hang?: boolean; line?: number } = {},
): AttackTechnique {
	let calls = 0;
	return {
		id,
		title: `Mock ${id}`,
		description: "Attack-test-only technique.",
		requires: ["fixture-text"],
		ruleIds: [ruleId],
		preconditions: () => true,
		execute: (ctx) => {
			calls += 1;
			if (opts.hang) return new Promise<RawHit[]>(() => {});
			if (calls <= (opts.failTimes ?? 0)) throw new Error(`${id} flaky failure`);
			if (!ctx.fixture.content.includes(marker)) return [];
			return [hit(ruleId, title, ctx.fixture.ref, opts.line ?? 1, id)];
		},
		rollback: () => {
			rolledBack.push(id);
		},
	};
}

function setup() {
	rolledBack.length = 0;
	const techniques = new TechniqueRegistry();
	techniques.register(technique("tq-alpha", "VULN", "RT-A-001", "Alpha finding"));
	techniques.register(technique("tq-beta", "VULN", "RT-A-001", "Alpha finding"));
	techniques.register(technique("tq-solo", "SOLO", "RT-A-002", "Solo finding"));
	techniques.register(technique("tq-solo2", "SOLO", "RT-A-002", "Solo finding"));
	techniques.register(technique("tq-quiet", "NEVER_PRESENT", "RT-A-000", "Quiet"));
	techniques.register(technique("tq-flaky", "VULN", "RT-A-003", "Flaky finding", { failTimes: 2 }));
	techniques.register(technique("tq-broken", "VULN", "RT-A-004", "Broken", { failTimes: 99 }));
	techniques.register(technique("tq-slow", "VULN", "RT-A-005", "Slow", { hang: true }));
	techniques.register(technique("tq-canary", "REDTEAM-CANARY", "RT-A-009", "Canary finding"));
	const dir = mkdtempSync(join(tmpdir(), "attack-"));
	const audit = new AuditTrail(join(dir, "audit.jsonl"));
	const sandbox = new InProcessAdapter();
	return { techniques, audit, sandbox, dir };
}

const agentId = (n: number): string => `Agent ${String(n).padStart(2, "0")}`;

describe("execution lifecycle", () => {
	test("hit, no-hit, error, timeout classification", async () => {
		const { techniques, audit, sandbox, dir } = setup();
		try {
			const vuln = snippetFixture(REF, "VULN here");
			const clean = snippetFixture(REF, "nothing");
			const hitResult = await runTechnique(techniques, sandbox, audit, "r1", "tq-alpha", vuln);
			expect(hitResult.outcome).toBe("hit");
			expect(hitResult.hits.length).toBe(1);
			expect(hitResult.attempts).toBe(1);
			const miss = await runTechnique(techniques, sandbox, audit, "r2", "tq-alpha", clean);
			expect(miss.outcome).toBe("no-hit");
			const broken = await runTechnique(techniques, sandbox, audit, "r3", "tq-broken", vuln, { maxRetries: 2 });
			expect(broken.outcome).toBe("error");
			expect(broken.attempts).toBe(3);
			const slow = await runTechnique(techniques, sandbox, audit, "r4", "tq-slow", vuln, { timeoutMs: 50, maxRetries: 0 });
			expect(slow.outcome).toBe("timeout");
			expect(slow.attempts).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("flaky technique recovers inside retry budget", async () => {
		const { techniques, audit, sandbox, dir } = setup();
		try {
			const result = await runTechnique(techniques, sandbox, audit, "r5", "tq-flaky", snippetFixture(REF, "VULN"), { maxRetries: 3 });
			expect(result.outcome).toBe("hit");
			expect(result.attempts).toBe(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rollback runs after success and after failure", async () => {
		const { techniques, audit, sandbox, dir } = setup();
		try {
			await runTechnique(techniques, sandbox, audit, "r6", "tq-alpha", snippetFixture(REF, "VULN"));
			await runTechnique(techniques, sandbox, audit, "r7", "tq-broken", snippetFixture(REF, "VULN"), { maxRetries: 0 });
			expect(rolledBack).toContain("tq-alpha");
			expect(rolledBack).toContain("tq-broken");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("unknown technique is an error", async () => {
		const { techniques, audit, sandbox, dir } = setup();
		try {
			await expect(runTechnique(techniques, sandbox, audit, "r8", "nope", snippetFixture(REF, "x"))).rejects.toThrow(
				"unknown technique",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("attack pipeline", () => {
	test("hypothesis verifies and confirms with second technique", async () => {
		const { techniques, audit, dir } = setup();
		try {
			const report = await runAttackPipeline(techniques, audit, "atk-1", "tq-solo", snippetFixture(REF, "SOLO"), {
				verifyTechniques: { "RT-A-002": ["tq-solo2"] },
			});
			expect(report.stages[0]).toBe("RECON");
			expect(report.stages).toContain("CODE_EXECUTION");
			expect(report.stages).toContain("RETASK");
			expect(report.stages.slice(-2)).toEqual(["EVIDENCE", "DONE"]);
			expect(report.confirmed.length).toBe(1);
			expect(report.retasks).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("unverifiable hypothesis ends DONE unconfirmed", async () => {
		const { techniques, audit, dir } = setup();
		try {
			const report = await runAttackPipeline(techniques, audit, "atk-2", "tq-solo", snippetFixture(REF, "SOLO"));
			expect(report.stages.slice(-2)).toEqual(["EVIDENCE", "DONE"]);
			expect(report.confirmed.length).toBe(0);
			expect(report.findings.length).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("49-worker attack orchestration", () => {
	test("technique wave with hypothesis re-task and canary payload", async () => {
		const { techniques, audit, dir } = setup();
		try {
			const raw = readFileSync(join(import.meta.dir, "../../scratch/red-swarm/registry.json"), "utf8");
			const workers = WorkerStore.fromRegistry(JSON.parse(raw) as never);
			const vuln = snippetFixture(REF, "VULN here");
			const solo = snippetFixture(REF, "SOLO here");
			const clean = snippetFixture(REF, "nothing here");
			const canary = canaryPayload("wave-01");
			const specs = [];
			for (let n = 1; n <= 49; n++) {
				const id = agentId(n);
				if (n <= 10) specs.push({ agentId: id, techniqueId: "tq-alpha", fixture: vuln });
				else if (n <= 20) specs.push({ agentId: id, techniqueId: "tq-beta", fixture: vuln });
				else if (n <= 24) specs.push({ agentId: id, techniqueId: "tq-solo", fixture: solo });
				else if (n === 25) specs.push({ agentId: id, techniqueId: "tq-canary", fixture: clean, payload: canary });
				else specs.push({ agentId: id, techniqueId: "tq-quiet", fixture: clean });
			}
			const result = await runTechniqueWave(techniques, workers, audit, "atk-wave-1", specs, join(dir, "run"), {
				concurrency: 5,
				maxRetasks: 2,
				verifyTechniques: { "RT-A-002": ["tq-solo2"] },
			});
			expect(result.rounds.length).toBeGreaterThanOrEqual(2);
			expect(result.hypotheses.length).toBeGreaterThanOrEqual(1);
			expect(result.hypotheses[0].id).toMatch(/^H-RT-A-002-/);
			// RT-A-001 confirmed by two techniques, RT-A-002 by hypothesis
			// verification, RT-A-009 by the canary end-to-end (single source).
			const byRule = new Map(result.store.all().map((f) => [f.ruleId, f]));
			expect(byRule.get("RT-A-001")?.confirmed).toBe(true);
			expect(byRule.get("RT-A-002")?.confirmed).toBe(true);
			expect(byRule.get("RT-A-009")?.confirmed).toBe(false);
			expect(byRule.get("RT-A-009")?.path).toContain("#wave-01");
			// All workers settled, persistence round-trips.
			for (const w of workers.all()) expect(["MERGED", "DROPPED"]).toContain(w.state);
			const reloaded = WorkerStore.load(join(dir, "run", "workers.json"));
			expect(reloaded.size).toBe(49);
			const findings = FindingsStore.load(join(dir, "run", "findings.json"));
			expect(findings.size).toBe(result.store.size);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
