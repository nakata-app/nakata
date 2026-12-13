import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActStore, } from "./store.ts";
import { advanceExecution, type AttemptResult } from "./execution.ts";
import { recoverExecution, shouldContinue } from "./recovery.ts";

// End-to-end wiring: ActStore (durable state) + advanceExecution (transition
// authority) + recovery. A minimal RuntimeExecution driver models what the
// engine/query layer does: open an Execution, run Attempts, apply the runtime
// transition, commit durably with CAS. Proves Execution survives Attempt and
// process boundaries — the V1 thesis, integration-tested against the real store.

const cwd = "/proj/rt";
function freshHome(): string {
	return mkdtempSync(join(tmpdir(), "rt-home-"));
}

/** Apply one Attempt result to a durably-open Execution via the transition
 *  authority + CAS commit. Returns the new committed status/version, or a
 *  "stale" signal when the Attempt was based on an out-of-date version. */
function applyAttempt(store: ActStore, id: string, attempt: AttemptResult) {
	const act = store.reopen(id);
	const t = advanceExecution({ status: act.status, version: act.cursor }, attempt);
	switch (t.op) {
		case "continue":
			return { committed: store.record(id, { reason: t.reason }, attempt.baseVersion) };
		case "suspend":
			return { committed: store.suspend(id, t.detail, attempt.baseVersion) };
		case "cancel":
			return { committed: store.cancel(id, t.detail, attempt.baseVersion) };
		case "close":
			return {
				committed:
					t.status === "verified"
						? store.close(id, { outcome: "VERIFIED", evidence: t.evidence }, attempt.baseVersion)
						: store.close(id, { outcome: "FAILED" }, attempt.baseVersion),
			};
		case "stale":
			return { stale: true as const };
	}
}

describe("Runtime integration (V1 M5): Execution survives Attempt + process boundaries", () => {
	test("ACCEPTANCE: inspect -> stop -> edit -> CRASH -> resume -> verify -> ONE completion", () => {
		const home = freshHome();
		// USER REQUEST opens one durable Execution.
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "sess", goal: "Inspect, fix, and verify the fixture." });
		const id = exec.id;

		// ATTEMPT 1: inspect, then nonterminal no-tool stop. Execution stays RUNNING.
		let base = store.reopen(id).cursor; // 1
		applyAttempt(store, id, { kind: "no_transition", baseVersion: base });
		expect(store.reopen(id).status).toBe("running");

		// ATTEMPT 2: edit (progress). Still running.
		base = store.reopen(id).cursor; // 2
		applyAttempt(store, id, { kind: "tool_progress", baseVersion: base });
		expect(store.reopen(id).status).toBe("running");

		// --- SIMULATE PROCESS/SESSION CRASH: drop the store instance entirely. ---
		const committedVersionBeforeCrash = store.reopen(id).cursor; // 3

		// --- RESTART: a brand-new process reopens from disk. ---
		const store2 = new ActStore(cwd, home);
		const packet = recoverExecution(store2, id);
		expect(packet).not.toBeNull();
		expect(packet!.executionId).toBe(id); // SAME durable identity
		expect(packet!.status).toBe("running"); // not auto-completed by the crash
		expect(packet!.version).toBe(committedVersionBeforeCrash); // committed state survived
		expect(shouldContinue(packet)).toBe(true);
		expect(packet!.objective).toBe("Inspect, fix, and verify the fixture.");

		// ATTEMPT 3 (post-restart, could be a different model): verify -> completion.
		const res = applyAttempt(store2, id, {
			kind: "verified_completion",
			baseVersion: packet!.version,
			evidence: ["mutations: 1", "checks-passed: 1"],
		});
		expect(res.committed?.status).toBe("verified");

		// Exactly one terminal state; reopening is idempotent and does not rerun.
		const final = new ActStore(cwd, home).reopen(id);
		expect(final.status).toBe("verified");
		expect(final.evidence.length).toBeGreaterThan(0);
		expect(shouldContinue(recoverExecution(new ActStore(cwd, home), id))).toBe(false);
	});

	test("WAITING acceptance: suspend survives restart; input arrival resumes SAME execution", () => {
		const home = freshHome();
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "s", goal: "deploy to prod" });
		// Attempt discovers required credential is missing -> waiting.
		applyAttempt(store, exec.id, { kind: "waiting", baseVersion: store.reopen(exec.id).cursor, detail: "prod credential" });
		expect(store.reopen(exec.id).status).toBe("suspended");

		// Restart: still waiting.
		const store2 = new ActStore(cwd, home);
		const pkt = recoverExecution(store2, exec.id)!;
		expect(pkt.status).toBe("suspended");
		expect(shouldContinue(pkt)).toBe(true);

		// Required input arrives -> resume the SAME execution, then continue.
		store2.resume(exec.id, pkt.version);
		expect(store2.reopen(exec.id).status).toBe("running");
	});

	test("STALE acceptance: version N; a transition advances to N+1; N-based commit refused", () => {
		const home = freshHome();
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "s", goal: "g" }); // v1
		const staleBase = store.reopen(exec.id).cursor; // Attempt A reads v1

		// A valid transition advances the Execution to v2.
		applyAttempt(store, exec.id, { kind: "tool_progress", baseVersion: staleBase }); // v1 -> v2

		// Attempt A returns LATE, still based on v1, and tries to commit.
		const late = applyAttempt(store, exec.id, { kind: "verified_completion", baseVersion: staleBase, evidence: ["x"] });
		expect(late).toEqual({ stale: true }); // authority rejects: base behind committed
		// No lost update: still running at v2, not verified.
		expect(store.reopen(exec.id).status).toBe("running");
		expect(store.reopen(exec.id).cursor).toBe(2);
	});

	test("CANCEL acceptance: cancellation is terminal and not auto-reinvoked", () => {
		const home = freshHome();
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "s", goal: "g" });
		applyAttempt(store, exec.id, { kind: "cancelled", baseVersion: store.reopen(exec.id).cursor });
		const pkt = recoverExecution(new ActStore(cwd, home), exec.id)!;
		expect(pkt.status).toBe("cancelled");
		expect(shouldContinue(pkt)).toBe(false);
	});

	test("PROVIDER ERROR acceptance: does not complete; execution stays runnable", () => {
		const home = freshHome();
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "s", goal: "g" });
		applyAttempt(store, exec.id, { kind: "provider_error", baseVersion: store.reopen(exec.id).cursor });
		const a = store.reopen(exec.id);
		expect(a.status).toBe("running");
		expect(a.outcome).toBeNull();
	});

	test("MODEL REPLACEMENT acceptance: Attempt A (model A) then Attempt B (model B), same execution", () => {
		const home = freshHome();
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "s", goal: "g" });
		// Model A does progress.
		applyAttempt(store, exec.id, { kind: "tool_progress", baseVersion: store.reopen(exec.id).cursor });
		// Reconstruct the work packet (no hidden CoT) — hand to a different model B.
		const pkt = recoverExecution(new ActStore(cwd, home), exec.id)!;
		expect(pkt.executionId).toBe(exec.id);
		// Model B completes from committed observable state only.
		const res = applyAttempt(new ActStore(cwd, home), exec.id, {
			kind: "verified_completion",
			baseVersion: pkt.version,
			evidence: ["checks-passed: 1"],
		});
		expect(res.committed?.status).toBe("verified");
	});

	test("GUARD EXHAUSTION acceptance: budget spent -> failed terminal, never verified", () => {
		const home = freshHome();
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "s", goal: "g" });
		const res = applyAttempt(store, exec.id, { kind: "guard_exhausted", baseVersion: store.reopen(exec.id).cursor });
		expect(res.committed?.status).toBe("failed");
		expect(res.committed?.outcome).not.toBe("VERIFIED");
	});
});
