// Execution-backend architecture tests: the orchestration layer must
// work identically through any backend, and no mock result may pass as
// real. Lab server + real probes; only technique stubs are test-local,
// never the execution path itself.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "../audit.ts";
import { EvidenceCollector } from "../evidence.ts";
import { normalize } from "../normalize.ts";
import { snippetFixture } from "../fixtures.ts";
import type { FixtureTarget } from "../types.ts";
import {
	AuthLockoutConfirm,
	AuthLockoutProbe,
	AuthLoginAltProbe,
	HttpHealthProbe,
} from "../probes.ts";
import { InProcessAdapter } from "../sandbox-adapter.ts";
import type { TargetAllowlist } from "../target-adapter.ts";
import { TechniqueRegistry, type AttackTechnique } from "../technique.ts";
import { runTechnique } from "../technique-runner.ts";
import { crossCheck } from "../verify.ts";
import { startVulnLab } from "../vuln-lab-server.ts";
import {
	assertRealResult,
	DirectExecutionAdapter,
	JailedExecutionAdapter,
	type ExecutionAdapter,
	type ExecutionResult,
} from "./execution-adapter.ts";

function setup() {
	const techniques = new TechniqueRegistry();
	techniques.register(HttpHealthProbe);
	techniques.register(AuthLockoutProbe);
	techniques.register(AuthLockoutConfirm);
	techniques.register(AuthLoginAltProbe);
	const dir = mkdtempSync(join(tmpdir(), "adapter-"));
	const audit = new AuditTrail(join(dir, "audit.jsonl"));
	return { techniques, audit, dir };
}

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	return { ...snippetFixture(url, ""), binding: { allowlist } } as unknown as FixtureTarget;
}

function rollbackCounterTechnique(id: string, log: string[]): AttackTechnique {
	return {
		id,
		title: id,
		description: "rollback probe",
		requires: ["fixture-text"],
		ruleIds: ["RT-T-RB"],
		preconditions: () => true,
		execute: () => [],
		rollback: () => {
			log.push(id);
		},
	};
}

describe("backend contract", () => {
	test("1. same plan through both backends yields the same hits", async () => {
		const lab = startVulnLab();
		const { techniques, audit, dir } = setup();
		try {
			const allowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const direct = new DirectExecutionAdapter(techniques, new InProcessAdapter(), audit, "t1");
			const jailed = new JailedExecutionAdapter({ allowlist, timeoutMs: 8_000 }, audit, "t1");
			const plan = {
				planId: "t1:probe-http-health",
				techniqueId: "probe-http-health",
				fixture: boundFixture(lab.url, allowlist),
			};
			const a = await direct.execute(plan);
			const b = await jailed.execute(plan);
			expect(a.status).toBe("hit");
			expect(b.status).toBe("hit");
			expect(a.hits.map((h) => `${h.ruleId}@${h.path}:${h.startLine}`)).toEqual(
				b.hits.map((h) => `${h.ruleId}@${h.path}:${h.startLine}`),
			);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("6. both backends implement the same contract", async () => {
		const lab = startVulnLab();
		const { techniques, audit, dir } = setup();
		try {
			const allowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const backends: ExecutionAdapter[] = [
				new DirectExecutionAdapter(techniques, new InProcessAdapter(), audit, "t6"),
				new JailedExecutionAdapter({ allowlist, timeoutMs: 8_000 }, audit, "t6"),
			];
			expect(backends.map((b) => b.backend).sort()).toEqual(["direct", "jailed"]);
			for (const backend of backends) {
				const result = await backend.execute({
					planId: "t6:probe-http-health",
					techniqueId: "probe-http-health",
					fixture: boundFixture(lab.url, allowlist),
				});
				assertRealResult(result, backend.backend);
				expect(result.status).toBe("hit");
			}
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("8. mock results rejected, mismatched backends rejected", () => {
		const fake = {
			planId: "x",
			techniqueId: "y",
			backend: "mock",
			status: "hit",
			hits: [],
			elapsedMs: 0,
		} as ExecutionResult;
		expect(() => assertRealResult(fake)).toThrow("mock execution result rejected");
		const real = { ...fake, backend: "direct" };
		expect(() => assertRealResult(real, "jailed")).toThrow("backend mismatch");
		expect(() => assertRealResult(real, "direct")).not.toThrow();
	});
});

describe("backend-agnostic orchestration", () => {
	test("2. runner produces the same outcome on either backend", async () => {
		const lab = startVulnLab();
		const { techniques, audit, dir } = setup();
		try {
			const allowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);
			const outcomes: string[] = [];
			for (const adapter of [
				new DirectExecutionAdapter(techniques, new InProcessAdapter(), audit, "t2"),
				new JailedExecutionAdapter({ allowlist, timeoutMs: 8_000 }, audit, "t2"),
			]) {
				const report = await runTechnique(techniques, new InProcessAdapter(), audit, "t2", "probe-auth-lockout", fixture, {
					adapter,
				});
				outcomes.push(report.outcome);
			}
			expect(outcomes).toEqual(["hit", "hit"]);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("3. evidence and verification are backend-independent", async () => {
		const lab = startVulnLab();
		const { techniques, audit, dir } = setup();
		try {
			const allowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);
			const direct = await runTechnique(techniques, new InProcessAdapter(), audit, "t3a", "probe-auth-lockout", fixture, {
				adapter: new DirectExecutionAdapter(techniques, new InProcessAdapter(), audit, "t3"),
			});
			const jailed = await runTechnique(techniques, new InProcessAdapter(), audit, "t3b", "probe-auth-lockout-confirm", fixture, {
				adapter: new JailedExecutionAdapter({ allowlist, timeoutMs: 8_000 }, audit, "t3"),
			});
			const collector = new EvidenceCollector();
			for (const hit of direct.hits) collector.add("probe-auth-lockout", hit);
			for (const hit of jailed.hits) collector.add("probe-auth-lockout-confirm", hit);
			const checked = crossCheck(normalize(collector.list(), 50));
			expect(checked.length).toBe(1);
			expect(checked[0].confirmed).toBe(true);
			expect(checked[0].confirmedBy.sort()).toEqual(["probe-auth-lockout", "probe-auth-lockout-confirm"]);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("4. retry and replan follow actual execution results", async () => {
		const lab = startVulnLab();
		const { techniques, audit, dir } = setup();
		techniques.register({
			id: "local-broken",
			title: "local broken",
			description: "always throws",
			requires: ["fixture-text"],
			ruleIds: ["RT-T-BROKEN"],
			preconditions: () => true,
			execute: () => {
				throw new Error("boom");
			},
			rollback: () => {},
		});
		try {
			const allowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const fixture = boundFixture(lab.url, allowlist);
			const adapter = new DirectExecutionAdapter(techniques, new InProcessAdapter(), audit, "t4");
			// Real execution error through the adapter: bounded retries.
			const broken = await runTechnique(techniques, new InProcessAdapter(), audit, "t4", "local-broken", fixture, {
				adapter,
				maxRetries: 2,
			});
			expect(broken.outcome).toBe("error");
			expect(broken.attempts).toBe(3);
			// No-hit on the alt path replans to lockout, both real.
			const alt = await runTechnique(techniques, new InProcessAdapter(), audit, "t4b", "probe-auth-alt", fixture, { adapter });
			expect(alt.outcome).toBe("no-hit");
			const lock = await runTechnique(techniques, new InProcessAdapter(), audit, "t4c", "probe-auth-lockout", fixture, { adapter });
			expect(lock.outcome).toBe("hit");
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("5. cleanup runs after success and after failure", async () => {
		const { audit, dir } = setup();
		const log: string[] = [];
		const techniques = new TechniqueRegistry();
		techniques.register(rollbackCounterTechnique("rb-ok", log));
		techniques.register({
			...rollbackCounterTechnique("rb-fail", log),
			execute: () => {
				throw new Error("boom");
			},
		});
		const adapter = new DirectExecutionAdapter(techniques, new InProcessAdapter(), audit, "t5");
		const fixture = snippetFixture("w", "x");
		const ok = await runTechnique(techniques, new InProcessAdapter(), audit, "t5a", "rb-ok", fixture, { adapter, maxRetries: 0 });
		expect(ok.outcome).toBe("no-hit");
		const failed = await runTechnique(techniques, new InProcessAdapter(), audit, "t5b", "rb-fail", fixture, { adapter, maxRetries: 0 });
		expect(failed.outcome).toBe("error");
		expect(log).toContain("rb-ok");
		expect(log).toContain("rb-fail");
		rmSync(dir, { recursive: true, force: true });
	});

	test("7. orchestration sources name no jail backend", () => {
		const root = join(import.meta.dir, "..");
		for (const file of ["technique-runner.ts", "lab-campaign.ts", "agent-interface.ts", "engine.ts"]) {
			const source = readFileSync(join(root, file), "utf8");
			expect(source).not.toContain("execution-jail");
			expect(source).not.toContain("ExecutionJail");
		}
		// The adapter module itself is the only bridge, and it is acyclic.
		const adapterSource = readFileSync(join(root, "execution", "execution-adapter.ts"), "utf8");
		expect(adapterSource).not.toContain("technique-runner");
		expect(adapterSource).not.toContain("lab-campaign");
	});
});
