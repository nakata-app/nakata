// R8: the final-audit completion gate is a REAL gate.
//   - advisor disabled  → completion allowed immediately (existing flow intact)
//   - CONTINUE          → completion allowed
//   - BLOCK / REVISE    → completion denied (worker cannot just say "done")
//   - provider fail + fail-closed → completion denied
//   - provider fail + fail-open   → completion allowed (advisor optional)

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointRunner } from "./checkpoint-runner.ts";
import { ADVISOR_DEFAULTS, type AdvisorConfig } from "./config.ts";
import { ManualAdvisorProvider } from "./provider.ts";
import { AdvisorStore } from "./store.ts";
import type { AdvisorVerdict, AdvisorVerdictKind } from "./types.ts";

let root: string;
let store: AdvisorStore;

function cfg(over: Partial<AdvisorConfig> = {}): AdvisorConfig {
	return { ...ADVISOR_DEFAULTS, enabled: true, ...over };
}

function fixed(kind: AdvisorVerdictKind) {
	return new ManualAdvisorProvider(async (cp): Promise<AdvisorVerdict> => ({
		checkpointId: cp.id,
		verdict: kind,
		confidence: 0.9,
		summary: `${kind}`,
		findings: [],
		createdAt: new Date().toISOString(),
	}));
}

function throwing() {
	return new ManualAdvisorProvider(async () => {
		throw new Error("provider unavailable");
	});
}

const input = { taskId: "t1", goal: "finish the widget", workerSummary: "done" };

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-gate-"));
	store = new AdvisorStore({ root });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("runCompletionGate (R8)", () => {
	test("advisor disabled → allowed immediately (existing flow unchanged)", async () => {
		const runner = new CheckpointRunner(store, fixed("BLOCK"), cfg({ enabled: false }));
		const r = await runner.runCompletionGate(input);
		expect(r.allowed).toBe(true);
		expect(r.outcome?.reviewed).toBe(false);
	});

	test("CONTINUE → completion allowed", async () => {
		const runner = new CheckpointRunner(store, fixed("CONTINUE"), cfg());
		const r = await runner.runCompletionGate(input);
		expect(r.allowed).toBe(true);
		expect(r.outcome?.verdict?.verdict).toBe("CONTINUE");
	});

	test("BLOCK → completion denied", async () => {
		const runner = new CheckpointRunner(store, fixed("BLOCK"), cfg());
		const r = await runner.runCompletionGate(input);
		expect(r.allowed).toBe(false);
		expect(r.note).toMatch(/denied/);
	});

	test("REVISE → completion denied (worker must revise, not complete)", async () => {
		const runner = new CheckpointRunner(store, fixed("REVISE"), cfg());
		const r = await runner.runCompletionGate(input);
		expect(r.allowed).toBe(false);
	});

	test("reviewCompletion=false → gate skips and allows (reason gated off)", async () => {
		const runner = new CheckpointRunner(store, fixed("BLOCK"), cfg({ reviewCompletion: false }));
		const r = await runner.runCompletionGate(input);
		expect(r.allowed).toBe(true);
	});

	test("provider unavailable + fail-closed → completion denied", async () => {
		const runner = new CheckpointRunner(store, throwing(), cfg({ failureMode: "closed" }));
		const r = await runner.runCompletionGate(input);
		expect(r.allowed).toBe(false);
	});

	test("provider unavailable + fail-open → completion allowed", async () => {
		const runner = new CheckpointRunner(store, throwing(), cfg({ failureMode: "open" }));
		const r = await runner.runCompletionGate(input);
		expect(r.allowed).toBe(true);
	});

	test("a real final_audit checkpoint is persisted for the gate", async () => {
		const runner = new CheckpointRunner(store, fixed("CONTINUE"), cfg());
		const r = await runner.runCompletionGate(input);
		const cpId = r.outcome?.verdict?.checkpointId;
		expect(cpId).toBeTruthy();
		expect(store.getCheckpoint(cpId as string)?.reason).toBe("final_audit");
	});
});
