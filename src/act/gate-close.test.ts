// M3 semantic + adversarial tests: the completion gate is the authority that
// writes Act terminal truth. Proves VERIFIED requires real (non-fabricated)
// evidence, premature/inconclusive claims never become VERIFIED, genuine
// failure stays failure, and the outcome↔status matrix.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closeFromGateOutcome,
	deriveGateEvidence,
	ActMirror,
	type GateEvidence,
} from "./mirror.ts";
import { ActStore } from "./store.ts";

function fresh() {
	return { home: mkdtempSync(join(tmpdir(), "act-gate-")), cwd: "/proj/g" };
}

describe("deriveGateEvidence — honest, never fabricated", () => {
	test("nothing verifiable → [] (so VERIFIED cannot be minted from nothing)", () => {
		expect(deriveGateEvidence({})).toEqual([]);
		expect(deriveGateEvidence({ mutations: [], tests: [] })).toEqual([]);
	});
	test("real mutations/claims/tests → truthful summary strings", () => {
		const ev: GateEvidence = {
			mutations: [{}, {}],
			tests: [{ status: "passed" }, { status: "passed" }, { status: "failed" }],
		};
		const out = deriveGateEvidence(ev);
		expect(out).toContain("mutations: 2");
		expect(out).toContain("checks-passed: 2");
		// No placeholder strings.
		expect(out.join(" ")).not.toMatch(/\b(ok|verified|runtime said done)\b/i);
	});
	test("conversational turn → truthful classification (not fake proof-of-work)", () => {
		const out = deriveGateEvidence({ conversational: true });
		expect(out.length).toBe(1);
		expect(out[0]).toContain("conversational-turn");
	});
});

describe("closeFromGateOutcome — the M3 authority matrix", () => {
	test("gate VERIFIED with real evidence → Act VERIFIED", () => {
		const r = closeFromGateOutcome("VERIFIED", { mutations: [{}] });
		expect(r.outcome).toBe("VERIFIED");
		expect(r.evidence.length).toBeGreaterThan(0);
	});
	test("gate VERIFIED with NO derivable evidence → INCONCLUSIVE (no fake verified)", () => {
		const r = closeFromGateOutcome("VERIFIED", {});
		expect(r.outcome).toBe("INCONCLUSIVE");
		expect(r.evidence).toEqual([]);
	});
	test("gate INCONCLUSIVE → INCONCLUSIVE", () => {
		expect(closeFromGateOutcome("INCONCLUSIVE", {}).outcome).toBe("INCONCLUSIVE");
	});
	test("gate FAILED → FAILED; gate BLOCKED → FAILED (distinct from inconclusive)", () => {
		expect(closeFromGateOutcome("FAILED", {}).outcome).toBe("FAILED");
		expect(closeFromGateOutcome("BLOCKED", {}).outcome).toBe("FAILED");
	});
	test("conversational VERIFIED → VERIFIED (has truthful evidence)", () => {
		const r = closeFromGateOutcome("VERIFIED", { conversational: true });
		expect(r.outcome).toBe("VERIFIED");
		expect(r.evidence[0]).toContain("conversational-turn");
	});
});

describe("ActMirror.closeFromGate — durable authoritative close", () => {
	test("A. premature textual completion (gate VERIFIED, no evidence) → Act NOT verified", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.record();
		// Model's prose "claimed done" but the gate produced no verifiable evidence.
		m.closeFromGate("VERIFIED", {});
		const a = new ActStore(cwd, home).reopen(m.id!);
		expect(a.status).not.toBe("verified"); // NOT a fake success
		expect(a.outcome).toBe("INCONCLUSIVE");
	});

	test("B. VERIFIED with real evidence → verified + evidence>0, survives reopen", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.closeFromGate("VERIFIED", { mutations: [{}] });
		const a = new ActStore(cwd, home).reopen(m.id!);
		expect(a.status).toBe("verified");
		expect(a.outcome).toBe("VERIFIED");
		expect(a.evidence.length).toBeGreaterThan(0);
	});

	test("D. genuine failure stays failed (not turned into inconclusive retry)", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.closeFromGate("FAILED", { tests: [{ status: "failed", required: true }] });
		const a = new ActStore(cwd, home).reopen(m.id!);
		expect(a.status).toBe("failed");
		expect(a.outcome).toBe("FAILED");
	});

	test("E. authoritative completion survives a fresh-store reopen (persistence)", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.closeFromGate("VERIFIED", { conversational: true });
		// brand-new store instance, disk only
		const a = new ActStore(cwd, home).reopen(m.id!);
		expect(a.status).toBe("verified");
		expect(a.terminalAt).not.toBeNull();
	});

	test("closeFromGate is idempotent (no history rewrite)", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.closeFromGate("VERIFIED", { mutations: [{}] });
		m.closeFromGate("FAILED", {}); // no-op
		const a = new ActStore(cwd, home).reopen(m.id!);
		expect(a.outcome).toBe("VERIFIED");
		expect(a.cursor).toBe(2);
	});
});
