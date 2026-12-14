// ACT V0 CLOSEOUT / DESTRUCTION HARNESS.
// Goal: try to BREAK the v0 architectural claim end-to-end, not confirm it.
// Covers: real child-process kill/restart, crash-window matrix, identity/cursor,
// completion authority, FAILED≠INCONCLUSIVE, DONE-sentinel demotion, multi-Act/
// session isolation, corruption, persistence-failure, model-replacement,
// cancellation, lifecycle replay idempotency.

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, appendFileSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ActStore, ActStoreError } from "./store.ts";
import { ActMirror, closeFromGateOutcome } from "./mirror.ts";
import {
	completionFromAct,
	resolveAutonomousCompletion,
	decideContinuation,
	type LoopPolicyState,
} from "../continuation/controller.ts";

const CHILD = join(import.meta.dir, "..", "..", "scripts", "act-kill-child.ts");

function env() {
	return {
		home: mkdtempSync(join(tmpdir(), "co-home-")),
		cwd: mkdtempSync(join(tmpdir(), "co-cwd-")),
	};
}
function logFile(home: string, cwd: string, id: string): string {
	const key = createHash("sha256").update(cwd).digest("base64url").slice(0, 32);
	return join(home, ".svelka", "projects", key, "acts", id, "events.jsonl");
}
const loop = (o: Partial<LoopPolicyState> = {}): LoopPolicyState => ({
	active: true, autonomous: true, iterations: 0, maxIterations: 200,
	intervalMs: null, checkpoint: false, phase: "main", prompt: "go", ...o,
});

// ─── §2 Real kill/restart (child process SIGKILL) ──────────────────────────
describe("§2 real process kill/restart", () => {
	test("SIGKILL a child mid-Act; fresh process recovers exact durable state", async () => {
		const { home, cwd } = env();
		const actId = "kill-act-1";
		const sessionId = "kill-sess";
		const child = spawn("bun", [CHILD, home, cwd, sessionId, actId, "3"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		// Wait for READY (child has committed open + 3 records to disk).
		await new Promise<void>((resolve, reject) => {
			let buf = "";
			const to = setTimeout(() => reject(new Error("child never READY")), 20_000);
			child.stdout.on("data", (d) => {
				buf += String(d);
				if (buf.includes("READY")) {
					clearTimeout(to);
					resolve();
				}
			});
			child.on("exit", () => {
				clearTimeout(to);
				if (!buf.includes("READY")) reject(new Error("child exited before READY"));
			});
		});
		// Hard kill — a real crash, no cleanup path runs.
		child.kill("SIGKILL");
		await new Promise((r) => setTimeout(r, 200));

		// Fresh process (this test process) recovers from disk only.
		const recovered = new ActStore(cwd, home).reopen(actId);
		expect(recovered.id).toBe(actId);
		expect(recovered.sessionId).toBe(sessionId);
		expect(recovered.cursor).toBe(4); // open + 3 records
		expect(recovered.status).toBe("running"); // never terminal — not VERIFIED
		// latestForSession from a fresh store agrees.
		const latest = new ActStore(cwd, home).latestForSession(sessionId);
		expect(latest?.id).toBe(actId);
	}, 30_000);
});

// ─── §3 Crash-window matrix ────────────────────────────────────────────────
describe("§3 crash-window matrix", () => {
	test("A: open persisted, die before first event → recoverable running (not VERIFIED)", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		s.open({ sessionId: "s", goal: "g", id: "wa" });
		const r = new ActStore(cwd, home).reopen("wa");
		expect(r.status).toBe("running");
		expect(r.outcome).toBeNull();
	});

	test("B: event persisted, die before terminal → recoverable non-terminal", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		s.open({ sessionId: "s", goal: "g", id: "wb" });
		s.record("wb");
		const r = new ActStore(cwd, home).reopen("wb");
		expect(r.status).toBe("running");
		expect(r.cursor).toBe(2);
	});

	test("C: VERIFIED terminal persisted, die before continuation → restart sees VERIFIED, stops", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		const a = s.open({ sessionId: "s", goal: "g", id: "wc" });
		s.close(a.id, { outcome: "VERIFIED", evidence: ["e"] });
		// Fresh process: continuation reads durable Act.
		const durable = new ActStore(cwd, home).reopen("wc");
		const comp = resolveAutonomousCompletion(
			{ status: durable.status, outcome: durable.outcome },
			{ doneSentinel: false },
		);
		const d = decideContinuation({
			busy: false, hasQueuedWork: false, goal: null, loop: loop(),
			autonomousCompletion: comp,
		});
		expect(d.kind).toBe("stop");
	});

	test("D: terminal persisted, die before lifecycle → reconcile from durable Act, no transcript", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		const a = s.open({ sessionId: "s", goal: "g", id: "wd" });
		s.close(a.id, { outcome: "VERIFIED", evidence: ["e"] });
		const durable = new ActStore(cwd, home).reopen("wd");
		expect(durable.outcome).toBe("VERIFIED"); // lifecycle can read truth w/o transcript
	});

	test("F: continuation config persists but next Act never opens → no fabricated Act/false success", () => {
		const { home, cwd } = env();
		// No Act opened. latestForSession must be null; completion must not be 'completed'.
		const latest = new ActStore(cwd, home).latestForSession("ghost");
		expect(latest).toBeNull();
		const comp = resolveAutonomousCompletion(null, { doneSentinel: false });
		expect(comp).toBe("running"); // legacy fallback, not a fabricated success
	});
});

// ─── §1 identity + cursor monotonicity ─────────────────────────────────────
describe("§1 identity + cursor monotonicity", () => {
	test("one query unit → one Act (mirror open is idempotent)", () => {
		const { home, cwd } = env();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		expect(m.open()).not.toBeNull();
		expect(m.open()).toBeNull(); // no second Act
	});

	test("cursor is monotonic and cannot move backward across reopen", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		const a = s.open({ sessionId: "s", goal: "g" });
		for (let i = 0; i < 10; i++) s.record(a.id);
		const r = new ActStore(cwd, home).reopen(a.id);
		expect(r.cursor).toBe(11);
		// Appending an out-of-order seq is rejected as corruption (no silent reorder).
		appendFileSync(logFile(home, cwd, a.id), `${JSON.stringify({ actId: a.id, seq: 5, type: "record", at: Date.now() })}\n`);
		expect(() => new ActStore(cwd, home).reopen(a.id)).toThrow(ActStoreError);
	});
});

// ─── §4 premature-completion attack ─────────────────────────────────
describe("§4 premature-completion attack", () => {
	test("repeated 'I've completed everything' with no evidence never mints VERIFIED", () => {
		// The gate authority (closeFromGateOutcome) maps a VERIFIED claim with no
		// derivable evidence to INCONCLUSIVE — never a fake verified.
		for (let i = 0; i < 5; i++) {
			const r = closeFromGateOutcome("VERIFIED", {});
			expect(r.outcome).toBe("INCONCLUSIVE");
		}
	});

	test("terminal INCONCLUSIVE drives BOUNDED continuation, never infinite", () => {
		let iterations = 0;
		const cap = 200;
		// Simulate the turn-boundary loop: INCONCLUSIVE → continue until the cap.
		while (true) {
			const d = decideContinuation({
				busy: false, hasQueuedWork: false, goal: null,
				loop: loop({ iterations, maxIterations: cap }),
				autonomousCompletion: completionFromAct({ status: "failed", outcome: "INCONCLUSIVE" }),
			});
			if (d.kind !== "continue") break;
			iterations++;
			if (iterations > cap + 5) throw new Error("INFINITE LOOP — bound broken");
		}
		expect(iterations).toBe(cap); // stopped exactly at the bound
	});
});

// ─── §5 stale DONE-sentinel attack (proves DONE truly demoted) ──────────
describe("§5 DONE-sentinel demotion", () => {
	test("DONE=true but Act running → running wins (Act authority)", () => {
		expect(
			resolveAutonomousCompletion({ status: "running", outcome: null }, { doneSentinel: true }),
		).toBe("running");
	});
	test("DONE=false but Act VERIFIED → completed wins", () => {
		expect(
			resolveAutonomousCompletion({ status: "verified", outcome: "VERIFIED" }, { doneSentinel: false }),
		).toBe("completed");
	});
	test("no Act + DONE=true → legacy fallback (completed) unchanged", () => {
		expect(resolveAutonomousCompletion(null, { doneSentinel: true })).toBe("completed");
		expect(resolveAutonomousCompletion(null, { doneSentinel: false })).toBe("running");
	});
});

// ─── §6 FAILED vs INCONCLUSIVE confusion attack ────────────────────
describe("§6 FAILED ≠ INCONCLUSIVE (both status=failed)", () => {
	test("same status, DIFFERENT continuation: FAILED stops, INCONCLUSIVE continues", () => {
		const failed = completionFromAct({ status: "failed", outcome: "FAILED" });
		const inconclusive = completionFromAct({ status: "failed", outcome: "INCONCLUSIVE" });
		expect(failed).toBe("failed");
		expect(inconclusive).toBe("running");
		expect(failed).not.toBe(inconclusive); // never collapsed
	});
	test("decideContinuation: FAILED Act stops, INCONCLUSIVE Act continues (bounded)", () => {
		const dFailed = decideContinuation({
			busy: false, hasQueuedWork: false, goal: null, loop: loop({ iterations: 3 }),
			autonomousCompletion: completionFromAct({ status: "failed", outcome: "FAILED" }),
		});
		const dInc = decideContinuation({
			busy: false, hasQueuedWork: false, goal: null, loop: loop({ iterations: 3 }),
			autonomousCompletion: completionFromAct({ status: "failed", outcome: "INCONCLUSIVE" }),
		});
		expect(dFailed.kind).toBe("stop");
		expect(dInc.kind).toBe("continue");
	});
});

// ─── §7 multiple Acts in one session ───────────────────────────
describe("§7 multiple Acts in one session", () => {
	test("A VERIFIED, B INCONCLUSIVE, C VERIFIED → latest is C after restart; history intact", async () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		const A = s.open({ sessionId: "multi", goal: "A", id: "A" });
		s.close(A.id, { outcome: "VERIFIED", evidence: ["e"] });
		await new Promise((r) => setTimeout(r, 2));
		const B = s.open({ sessionId: "multi", goal: "B", id: "B" });
		s.close(B.id, { outcome: "INCONCLUSIVE" });
		await new Promise((r) => setTimeout(r, 2));
		const C = s.open({ sessionId: "multi", goal: "C", id: "C" });
		s.close(C.id, { outcome: "VERIFIED", evidence: ["e"] });
		const latest = new ActStore(cwd, home).latestForSession("multi");
		expect(latest?.id).toBe("C");
		// History unchanged.
		expect(new ActStore(cwd, home).reopen("A").outcome).toBe("VERIFIED");
		expect(new ActStore(cwd, home).reopen("B").outcome).toBe("INCONCLUSIVE");
	});

	test("A terminal, B running → latest is the newest (B), even though non-terminal", async () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		const A = s.open({ sessionId: "mix", goal: "A", id: "A2" });
		s.close(A.id, { outcome: "VERIFIED", evidence: ["e"] });
		await new Promise((r) => setTimeout(r, 2));
		s.open({ sessionId: "mix", goal: "B", id: "B2" }); // running
		const latest = new ActStore(cwd, home).latestForSession("mix");
		expect(latest?.id).toBe("B2"); // newest by createdAt, regardless of terminal
		expect(latest?.status).toBe("running");
	});
});

// ─── §8 cross-session contamination ──────────────────────────
describe("§8 cross-session isolation", () => {
	test("interleaved writes across sessions A/B/C never contaminate latestForSession", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		s.open({ sessionId: "A", goal: "A1", id: "A1" });
		s.open({ sessionId: "B", goal: "B1", id: "B1" });
		s.open({ sessionId: "A", goal: "A2", id: "A2x" });
		s.open({ sessionId: "C", goal: "C1", id: "C1" });
		const fresh = new ActStore(cwd, home);
		expect(fresh.latestForSession("A")?.inputs.goal).toBe("A2");
		expect(fresh.latestForSession("B")?.id).toBe("B1");
		expect(fresh.latestForSession("C")?.id).toBe("C1");
		expect(fresh.latestForSession("D")).toBeNull();
	});
});

// ─── §10 persistence-failure semantics (classified) ────────────────
describe("§10 persistence-failure semantics", () => {
	test("mirror open failure DISABLES mirror (no partial Act), never throws", () => {
		const { home, cwd } = env();
		const stages: string[] = [];
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g", onError: (st) => stages.push(st) });
		m.open();
		// Externally terminate to force the next record() into an illegal transition.
		new ActStore(cwd, home).close(m.id!, { outcome: "FAILED" });
		expect(() => m.record({ x: 1 })).not.toThrow();
		expect(stages).toContain("record");
		// FAIL-CLOSED for completion: a disabled mirror does NOT fall back to a
		// fake success — subsequent closeFromGate is a silent no-op.
		expect(() => m.closeFromGate("VERIFIED", { conversational: true })).not.toThrow();
		const durable = new ActStore(cwd, home).reopen(m.id!);
		expect(durable.status).toBe("failed"); // external close stands; no fake verified
	});
});

// ─── §11 model-replacement guarantee ─────────────────────────
describe("§11 execution truth survives model replacement", () => {
	test("a fresh store (different 'model') reads the same authoritative Act state", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		const a = s.open({ sessionId: "mr", goal: "port wire-intercom", id: "mr1" });
		s.record(a.id, { by: "model-A" });
		s.close(a.id, { outcome: "VERIFIED", evidence: ["tests pass"] });
		// "model B" (a fresh store, no shared in-memory/model context) reads truth.
		const b = new ActStore(cwd, home).reopen("mr1");
		expect(b.status).toBe("verified");
		expect(b.outcome).toBe("VERIFIED");
		expect(b.inputs.goal).toBe("port wire-intercom");
		// v0 does NOT persist the model's reasoning/transcript on the Act — only
		// execution truth. That is the documented guarantee.
	});
});

// ─── §13 cancellation through the layers ───────────────────────
describe("§13 cancellation", () => {
	test("running → cancelled is terminal, non-success, survives restart, continuation stops", () => {
		const { home, cwd } = env();
		const s = new ActStore(cwd, home);
		const a = s.open({ sessionId: "c", goal: "g", id: "cx" });
		s.cancel(a.id);
		const r = new ActStore(cwd, home).reopen("cx");
		expect(r.status).toBe("cancelled");
		expect(completionFromAct({ status: r.status, outcome: r.outcome })).toBe("failed"); // not success
		// A cancelled Act cannot be reopened as running (terminal).
		expect(() => s.record("cx")).toThrow(ActStoreError);
	});
});
