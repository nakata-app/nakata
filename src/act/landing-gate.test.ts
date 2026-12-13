// LANDING-GATE: Act persistence-failure authority proof.
//
// The invariant under test: once an execution enters the Act-aware (autonomous)
// path, loss of Act authority (open/record/close/read failure) must NEVER
// silently downgrade it to legacy DONE/lifecycle completion authority. It may
// become blocked/infrastructure-failed, but never "old-session semantics".
//
// "Act-enabled execution" marker: the autonomous continuation path always
// expects an Act, so resolveAutonomousCompletion is called with actEnabled=true.
// A genuine legacy (no-Act) session calls it with actEnabled=false.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	resolveAutonomousCompletion,
	decideContinuation,
	type LoopPolicyState,
} from "../continuation/controller.ts";
import { ActMirror } from "./mirror.ts";
import { ActStore } from "./store.ts";

const loop = (o: Partial<LoopPolicyState> = {}): LoopPolicyState => ({
	active: true, autonomous: true, iterations: 3, maxIterations: 200,
	intervalMs: null, checkpoint: false, phase: "main", prompt: "go", ...o,
});

// Simulate the entry.ts autonomousCompletionFromAct read: try to read the latest
// Act; whatever the outcome, resolve with actEnabled=true (autonomous run).
function autonomousCompletion(
	store: ActStore,
	sessionId: string,
	doneSentinel: boolean,
): ReturnType<typeof resolveAutonomousCompletion> {
	let act: { status: ActStatusLite; outcome: ActOutcomeLite } | null = null;
	try {
		const latest = store.latestForSession(sessionId);
		if (latest) act = { status: latest.status, outcome: latest.outcome };
	} catch {
		/* read failure → act stays null → fail closed (actEnabled) */
	}
	return resolveAutonomousCompletion(act, { doneSentinel }, true);
}
type ActStatusLite = "running" | "suspended" | "verified" | "failed" | "cancelled";
type ActOutcomeLite = "VERIFIED" | "FAILED" | "INCONCLUSIVE" | null;

describe("LANDING GATE — the authority-fallback rule (unit)", () => {
	test("actEnabled + no Act + DONE=true → blocked, NEVER completed", () => {
		const r = resolveAutonomousCompletion(null, { doneSentinel: true }, true);
		expect(r).toBe("blocked"); // NOT "completed" — DONE cannot regain authority
	});

	test("actEnabled + no Act + DONE=false → blocked (not running/legacy)", () => {
		expect(resolveAutonomousCompletion(null, { doneSentinel: false }, true)).toBe("blocked");
	});

	test("LEGACY (actEnabled=false) + no Act + DONE=true → completed (fallback preserved)", () => {
		expect(resolveAutonomousCompletion(null, { doneSentinel: true }, false)).toBe("completed");
		expect(resolveAutonomousCompletion(null, { doneSentinel: true })).toBe("completed"); // default false
	});

	test("actEnabled + real Act still wins (VERIFIED) — no regression", () => {
		const r = resolveAutonomousCompletion(
			{ status: "verified", outcome: "VERIFIED" }, { doneSentinel: false }, true,
		);
		expect(r).toBe("completed");
	});
});

describe("LANDING GATE — §1 open failure", () => {
	test("open fails → no Act on disk → autonomous run blocks, DONE cannot complete it", () => {
		const home = mkdtempSync(join(tmpdir(), "lg-"));
		const cwd = mkdtempSync(join(tmpdir(), "lg-cwd-"));
		// No Act was ever opened (simulating open failure). A stale DONE sentinel is set.
		const comp = autonomousCompletion(new ActStore(cwd, home), "sess-open-fail", true);
		expect(comp).toBe("blocked");
		const d = decideContinuation({
			busy: false, hasQueuedWork: false, goal: null, loop: loop(),
			autonomousCompletion: comp,
		});
		expect(d.kind).toBe("blocked"); // fail-closed, not a fabricated completion
	});

	test("mirror open failure disables the mirror (no partial Act), never throws", () => {
		const home = mkdtempSync(join(tmpdir(), "lg-"));
		const cwd = mkdtempSync(join(tmpdir(), "lg-cwd-"));
		const stages: string[] = [];
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g", onError: (st) => stages.push(st) });
		m.open();
		// Externally terminate to force subsequent ops to fail (illegal transition).
		new ActStore(cwd, home).close(m.id!, { outcome: "FAILED" });
		expect(() => m.record({ x: 1 })).not.toThrow();
		expect(() => m.closeFromGate("VERIFIED", { conversational: true })).not.toThrow();
		expect(stages.length).toBeGreaterThan(0); // failure observed, swallowed
	});
});

describe("LANDING GATE — §2 record failure", () => {
	test("record fails mid-run → Act stays running on disk → not completed by DONE", () => {
		const home = mkdtempSync(join(tmpdir(), "lg-"));
		const cwd = mkdtempSync(join(tmpdir(), "lg-cwd-"));
		const store = new ActStore(cwd, home);
		store.open({ sessionId: "sess-rec", goal: "g", id: "rec1" });
		// A record failure leaves the Act running (not terminal). The read succeeds
		// and returns a RUNNING Act → completionFromAct → running, DONE irrelevant.
		const comp = autonomousCompletion(store, "sess-rec", true);
		expect(comp).toBe("running"); // Act authority: running, not DONE-completed
	});
});

describe("LANDING GATE — §3 close failure (most important)", () => {
	test("gate VERIFIED but close FAILED to persist → Act still running → NOT completed via DONE", () => {
		const home = mkdtempSync(join(tmpdir(), "lg-"));
		const cwd = mkdtempSync(join(tmpdir(), "lg-cwd-"));
		const store = new ActStore(cwd, home);
		store.open({ sessionId: "sess-close", goal: "g", id: "close1" });
		// Simulate: the gate decided VERIFIED, but the durable close never landed —
		// so on disk the Act is STILL running. A stale DONE sentinel is present.
		const comp = autonomousCompletion(store, "sess-close", true);
		// The durable truth is `running`; a failed close cannot be rescued into
		// "completed" by the DONE hint. Result is running (Act authority), NOT completed.
		expect(comp).not.toBe("completed");
		expect(comp).toBe("running");
	});

	test("if the read itself ALSO fails after a failed close → blocked, never completed", () => {
		// Worst case: no readable Act AND a stale DONE. actEnabled forces blocked.
		expect(resolveAutonomousCompletion(null, { doneSentinel: true }, true)).toBe("blocked");
	});
});

describe("LANDING GATE — §4 latestForSession read failure", () => {
	test("read throws for an Act-enabled run → blocked, not silent legacy fallback", () => {
		// A store whose latestForSession throws (simulated infra failure).
		const throwingStore = {
			latestForSession() {
				throw new Error("disk read failure");
			},
		} as unknown as ActStore;
		const comp = autonomousCompletion(throwingStore, "sess-read", true);
		expect(comp).toBe("blocked"); // caught → null → actEnabled → blocked
	});
});

describe("LANDING GATE — legacy sessions still work (no over-correction)", () => {
	test("genuine no-Act (legacy) session with DONE still completes via fallback", () => {
		// actEnabled=false path: unchanged legacy semantics.
		expect(resolveAutonomousCompletion(null, { doneSentinel: true }, false)).toBe("completed");
		expect(resolveAutonomousCompletion(null, { doneSentinel: false }, false)).toBe("running");
	});
});
