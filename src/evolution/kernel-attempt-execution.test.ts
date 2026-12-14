import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvolutionObserver, assertsContinuation } from "./observer.ts";
import { evaluateCompletion } from "./completion-gate.ts";
import type { CompletionEvidence } from "./types.ts";
import type { EngineEvent } from "../agent/engine.ts";

/**
 * Normal Agent Execution Kernel V0 regression tests.
 *
 * Central invariant: MODEL STOPPED ≠ EXECUTION COMPLETED, and ATTEMPT ≠
 * EXECUTION, WITHIN a single user request (no Auto Mode). The completion gate is
 * the runtime authority; the observer produces the evidence it decides on. These
 * tests pin two real defects the observer had:
 *
 *  1. An INTERMEDIATE completion phrase followed by a continuation phrase
 *     ("I've applied the patch. Next I'll run the tests.") must NOT suppress
 *     continuation intent — otherwise Attempt 2 of the canonical fix→verify
 *     scenario prematurely finalizes.
 *  2. The assistant-text tail must be attempt-scoped: phrases from Attempt 1 must
 *     not leak into Attempt 2's evidence. `turn_started` resets the tail.
 */

function text(content: string): EngineEvent {
	return { type: "text", content } as EngineEvent;
}
const turnStarted: EngineEvent = { type: "turn_started", startedAt: 0 } as EngineEvent;

const observerCwd = mkdtempSync(join(tmpdir(), "svelka-kernel-observer-"));
afterAll(() => rmSync(observerCwd, { recursive: true, force: true }));

function makeObserver(): EvolutionObserver {
	// A dedicated empty non-git cwd keeps evidence "unattested" while making
	// these text-signal tests independent of whatever unrelated files happen
	// to be present in the host machine's shared /tmp directory.
	return new EvolutionObserver({
		sessionId: "kernel-test",
		cwd: observerCwd,
		model: "test",
		systemPrompt: "",
		tools: [],
		messages: [],
	});
}

describe("Kernel V0: attempt ≠ execution (observer evidence)", () => {
	test("defect 1: intermediate completion + continuation ⇒ continuationIntent stays true", () => {
		const obs = makeObserver();
		obs.observe(turnStarted);
		// Attempt-2 shape of the canonical scenario: a completed INTERMEDIATE
		// action, then an explicit announcement of the next step, no tool call.
		obs.observe(text("I've applied the patch. Next I'll run the tests."));
		const ev = obs.collect("stop");
		// The runtime must keep going: this is a progress update, not a final answer.
		expect(ev.continuationIntent).toBe(true);
	});

	test("defect 2: assistantTextTail is attempt-scoped (turn_started resets it)", () => {
		const obs = makeObserver();
		// Attempt 1 announces continuation.
		obs.observe(turnStarted);
		obs.observe(text("Now I'll inspect the affected modules."));
		expect(obs.collect("stop").continuationIntent).toBe(true);
		// Attempt 2 is a genuine plain final answer — Attempt 1's phrase must NOT
		// leak forward and force a spurious continuation.
		obs.observe(turnStarted);
		obs.observe(text("The bug was a missing null check; here is the corrected behavior."));
		expect(obs.collect("stop").continuationIntent).toBe(false);
	});

	test("regression: a genuine final answer still does NOT trip continuation", () => {
		const obs = makeObserver();
		obs.observe(turnStarted);
		obs.observe(text("I fixed it. Let me know if you need anything else."));
		expect(obs.collect("stop").continuationIntent).toBe(false);
	});

	test("regression: pure conversational answer produces no continuation intent", () => {
		const obs = makeObserver();
		obs.observe(turnStarted);
		obs.observe(text("4."));
		const ev = obs.collect("stop");
		expect(ev.continuationIntent).toBe(false);
		expect(ev.claimedCompletionWithoutWork).toBe(false);
	});

	test("Turkish intermediate-done + continuation ⇒ continuationIntent stays true", () => {
		const obs = makeObserver();
		obs.observe(turnStarted);
		obs.observe(text("Yamayı uyguladım. Şimdi testleri çalıştırmaya geçiyorum."));
		expect(obs.collect("stop").continuationIntent).toBe(true);
	});
});

// Evidence for a nonterminal continuation stop (no work, announced more).
function continuationEvidence(): CompletionEvidence {
	return {
		evidenceComplete: true,
		expectedMutation: false,
		mutations: [],
		tests: [{ name: "repo", status: "not_applicable", required: false, durationMs: 0 }],
		stopReason: "stop",
		userInputRequired: false,
		continuationIntent: true,
	};
}

describe("Kernel V0: runtime authority is bounded and honest (completion gate)", () => {
	test("bounded no-progress loop: continuation retries, then BLOCKED — never a success", () => {
		const max = 2;
		// Attempts under budget keep the execution RUNNING (retry).
		expect(evaluateCompletion(continuationEvidence(), 0, max).action).toBe("retry");
		expect(evaluateCompletion(continuationEvidence(), 1, max).action).toBe("retry");
		// Budget exhausted: terminal, but BLOCKED (not VERIFIED) — a stuck non-progress
		// state must never be reported as success just because the retry budget ran out.
		const exhausted = evaluateCompletion(continuationEvidence(), max, max);
		expect(exhausted.action).toBe("complete");
		if (exhausted.action !== "complete") throw new Error("expected complete");
		expect(exhausted.outcome).toBe("BLOCKED");
		expect(exhausted.outcome).not.toBe("VERIFIED");
	});

	test("successful verify command is captured as grounded test evidence", () => {
		const observer = makeObserver();
		observer.observe(turnStarted);
		observer.observe({
			type: "tool_call",
			toolCall: { id: "verify-1", name: "Bash", input: { command: "bun run verify" } },
		} as EngineEvent);
		observer.observe({
			type: "tool_result",
			toolResult: { toolCallId: "verify-1", content: "271/271 suites passed\\n1544 pass\\nbuild OK", isError: false },
		} as EngineEvent);

		const evidence = observer.collect("end_turn");
		expect(evidence.tests).toEqual([
			expect.objectContaining({
				name: "bun run verify",
				status: "passed",
				required: true,
			}),
		]);
		expect(evidence.tests[0]?.outputHash).toBeTruthy();
		expect(evidence.tests[0]?.status).not.toBe("not_applicable");
	});

	test("genuine waiting-for-user finalizes BLOCKED, not retried forever", () => {
		const ev = { ...continuationEvidence(), continuationIntent: false, userInputRequired: true };
		const d = evaluateCompletion(ev, 0, 2);
		expect(d.action).toBe("complete");
		if (d.action !== "complete") throw new Error("expected complete");
		expect(d.outcome).toBe("BLOCKED");
	});

	test("false-positive advice to the user is NOT self-continuation intent", () => {
		// Advice phrased for the USER ("You can continue by editing X") is not the model
		// announcing its OWN next step. The narrow detector must not trip on it.
		expect(assertsContinuation("You can continue by editing config.ts and running the tests.")).toBe(false);
		expect(assertsContinuation("To proceed, you would edit the file and re-run.")).toBe(false);
	});
});
