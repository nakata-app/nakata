import { afterEach, describe, expect, test } from "bun:test";
import { type EngineEvent, runAgent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";

// B1 — opt-in engine-side verification gate (SVELKA_VERIFY_GATE=1).
//
// These tests drive the REAL engine loop with a stub provider, so they exercise
// exactly the code the engine runs: the actor turns come from complete(), and
// the independent verifier verdicts from completeSync() (the precise call
// runVerification makes). The verifier model is forced to DIFFER from the actor
// via SVELKA_SMALL_FAST_MODEL so the gate is active; when it is absent the gate
// skips, and when SVELKA_VERIFY_GATE is unset the gate is a no-op.

const ACTOR_MODEL = "actor-model";
const VERIFIER_MODEL = "verifier-model";

interface Stub {
	provider: LLMProvider;
	actorCalls: () => number;
	verifierCalls: () => number;
}

// actorTurns: events yielded per actor turn (indexed by provider call).
// verdicts: raw verifier replies parseVerdict() reads (final line VERDICT: X).
function stub(actorTurns: EngineEvent[][], verdicts: string[]): Stub {
	let actorIndex = 0;
	let actorCount = 0;
	let verifierCount = 0;
	return {
		actorCalls: () => actorCount,
		verifierCalls: () => verifierCount,
		provider: {
			type: "openai",
			model: ACTOR_MODEL,
			async *complete() {
				actorCount++;
				const turn = actorTurns[Math.min(actorIndex++, actorTurns.length - 1)] ?? [];
				for (const event of turn) yield event as never;
			},
			async completeSync() {
				const reply = verdicts[Math.min(verifierCount, verdicts.length - 1)] ?? "VERDICT: PARTIAL";
				verifierCount++;
				return reply;
			},
			async healthCheck() { return true; },
			async listModels() { return [ACTOR_MODEL, VERIFIER_MODEL]; },
		},
	};
}

const text = (content: string): EngineEvent => ({ type: "text", content });
const stop = (): EngineEvent => ({ type: "done", stopReason: "stop" });
const toolCall = (id: string): EngineEvent => ({
	type: "tool_call",
	toolCall: { id, name: "Read", input: { path: "src/agent/engine.ts" } },
});
const toolDone = (): EngineEvent => ({ type: "done", stopReason: "tool_calls" });

async function drive(
	stubbed: Stub,
	overrides: Partial<import("./engine.ts").RunAgentOptions> = {},
): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const event of runAgent({
		provider: stubbed.provider,
		systemPrompt: "fixture",
		model: ACTOR_MODEL,
		maxTokens: 10,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "Do the task." }],
		...overrides,
	})) events.push(event);
	return events;
}

const lastDone = (events: EngineEvent[]) => events.findLast((event) => event.type === "done");

// Snapshot and restore the gate env so no test leaks into the rest of the
// suite: the gate MUST stay OFF by default everywhere else.
const ENV_KEYS = [
	"SVELKA_VERIFY_GATE",
	"NAKATA_VERIFY_GATE",
	"SVELKA_SMALL_FAST_MODEL",
	"NAKATA_SMALL_FAST_MODEL",
	"SVELKA_VERIFY_GATE_MAX_RETRIES",
	"NAKATA_VERIFY_GATE_MAX_RETRIES",
	"SVELKA_VERIFY_GATE_STRICT",
	"NAKATA_VERIFY_GATE_STRICT",
] as const;
const saved: Record<string, string | undefined> = {};
function setEnv(vars: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
	for (const key of ENV_KEYS) {
		saved[key] = process.env[key];
		if (vars[key] === undefined) delete process.env[key];
		else process.env[key] = vars[key];
	}
}
afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

describe("B1 verification gate", () => {
	test("FAIL verdict injects a corrective user turn, then PASS emits VERIFIED", async () => {
		setEnv({ SVELKA_VERIFY_GATE: "1", SVELKA_SMALL_FAST_MODEL: VERIFIER_MODEL });
		const s = stub(
			[
				[text("Done. All requested changes are complete."), stop()],
				[text("The remaining issue has been resolved."), stop()],
			],
			[
				"Missing tests for the new branch.\nVERDICT: FAIL",
				"Tests present and passing.\nVERDICT: PASS",
			],
		);
		const events = await drive(s);
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		// The model got a second turn and the verifier ran on each natural stop.
		expect(s.actorCalls()).toBe(2);
		expect(s.verifierCalls()).toBe(2);
		// The corrective (Reflexion) user message was appended, carrying the evidence.
		const injected = done?.messages?.find(
			(m) =>
				m.type === "user" &&
				typeof m.content === "string" &&
				m.content.includes("independent verifier"),
		);
		expect(injected).toBeDefined();
		if (injected && injected.type === "user") {
			expect(injected.content).toContain("Missing tests for the new branch.");
		}
	});

	test("PASS verdict lets completion emit VERIFIED without re-entry", async () => {
		setEnv({ SVELKA_VERIFY_GATE: "1", SVELKA_SMALL_FAST_MODEL: VERIFIER_MODEL });
		const s = stub(
			[[text("Done. The task is complete."), stop()]],
			["Evidence is complete.\nVERDICT: PASS"],
		);
		const events = await drive(s);
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		expect(s.actorCalls()).toBe(1);
		expect(s.verifierCalls()).toBe(1);
		const injected = done?.messages?.some(
			(m) =>
				m.type === "user" &&
				typeof m.content === "string" &&
				m.content.includes("independent verifier"),
		);
		expect(injected).toBe(false);
	});

	test("persistent FAIL after the retry cap marks evidence unconfirmed, never a clean VERIFIED", async () => {
		setEnv({ SVELKA_VERIFY_GATE: "1", SVELKA_SMALL_FAST_MODEL: VERIFIER_MODEL });
		const s = stub(
			[
				[toolCall("read-1"), toolDone()],
				[text("Done. The change is in place."), stop()],
				[text("Done. Adjusted per the feedback."), stop()],
			],
			[
				"Still missing the test.\nVERDICT: FAIL",
				"Test still absent.\nVERDICT: FAIL",
			],
		);
		const events = await drive(s);
		const done = lastDone(events);

		// Done shape is kept (least-invasive honest signal) ...
		expect(done?.outcome).toBe("VERIFIED");
		// ... but a tool DID run, so evidenceComplete:false here is the gate's
		// honest "unconfirmed", not the zero-tool default.
		expect(done?.completionEvidence?.toolCallCount).toBeGreaterThanOrEqual(1);
		expect(done?.completionEvidence?.evidenceComplete).toBe(false);
		// Exactly ONE corrective re-entry (default cap = 1): tool turn + 2 stops.
		expect(s.actorCalls()).toBe(3);
		expect(s.verifierCalls()).toBe(2);
	});

	test("SVELKA_VERIFY_GATE_MAX_RETRIES=0 allows zero corrective passes", async () => {
		setEnv({
			SVELKA_VERIFY_GATE: "1",
			SVELKA_SMALL_FAST_MODEL: VERIFIER_MODEL,
			SVELKA_VERIFY_GATE_MAX_RETRIES: "0",
		});
		const s = stub(
			[
				[toolCall("read-1"), toolDone()],
				[text("Done. The change is in place."), stop()],
			],
			["Missing the test.\nVERDICT: FAIL"],
		);
		const events = await drive(s);
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		expect(done?.completionEvidence?.evidenceComplete).toBe(false);
		expect(done?.completionEvidence?.toolCallCount).toBeGreaterThanOrEqual(1);
		// No corrective re-entry at all: tool turn + single stop.
		expect(s.actorCalls()).toBe(2);
		expect(s.verifierCalls()).toBe(1);
	});

	test("gate OFF (default) is a no-op: verifier never called", async () => {
		setEnv({}); // all gate env unset
		const s = stub(
			[[text("Done. Completed."), stop()]],
			["unused\nVERDICT: FAIL"],
		);
		const events = await drive(s);
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		expect(s.verifierCalls()).toBe(0);
		expect(s.actorCalls()).toBe(1);
	});

	test("gate ON but no distinct verifier model configured: skip and emit VERIFIED", async () => {
		setEnv({ SVELKA_VERIFY_GATE: "1" }); // no SVELKA_SMALL_FAST_MODEL => verifier === actor
		const s = stub(
			[[text("Done. Completed."), stop()]],
			["unused\nVERDICT: FAIL"],
		);
		const events = await drive(s);
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		expect(s.verifierCalls()).toBe(0);
	});

	test("NAKATA_VERIFY_GATE=1 activates the gate identically to SVELKA_VERIFY_GATE", async () => {
		setEnv({ NAKATA_VERIFY_GATE: "1", NAKATA_SMALL_FAST_MODEL: VERIFIER_MODEL });
		const s = stub(
			[
				[text("Done. Initial attempt."), stop()],
				[text("Done. Corrected attempt."), stop()],
			],
			[
				"Missing proof.\nVERDICT: FAIL",
				"Proof present.\nVERDICT: PASS",
			],
		);
		const events = await drive(s);
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		expect(s.actorCalls()).toBe(2);
		expect(s.verifierCalls()).toBe(2);
	});

	test("programmatic opts.verifyGate and opts.verifierModel activates without env", async () => {
		setEnv({}); // all env unset
		const s = stub(
			[
				[text("Done. First try."), stop()],
				[text("Done. Second try."), stop()],
			],
			[
				"Incomplete implementation.\nVERDICT: FAIL",
				"Complete.\nVERDICT: PASS",
			],
		);
		const events = await drive(s, {
			verifyGate: true,
			verifierModel: VERIFIER_MODEL,
		});
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		expect(s.actorCalls()).toBe(2);
		expect(s.verifierCalls()).toBe(2);
	});

	test("strict mode retries on PARTIAL verdict before accepting PASS", async () => {
		setEnv({ NAKATA_VERIFY_GATE: "1", NAKATA_SMALL_FAST_MODEL: VERIFIER_MODEL, NAKATA_VERIFY_GATE_STRICT: "1" });
		const s = stub(
			[
				[text("Done. Partial work done."), stop()],
				[text("Done. Finished remaining work."), stop()],
			],
			[
				"Only partial changes observed.\nVERDICT: PARTIAL",
				"All items verified.\nVERDICT: PASS",
			],
		);
		const events = await drive(s);
		const done = lastDone(events);

		expect(done?.outcome).toBe("VERIFIED");
		expect(s.actorCalls()).toBe(2);
		expect(s.verifierCalls()).toBe(2);
		const injected = done?.messages?.find(
			(m) =>
				m.type === "user" &&
				typeof m.content === "string" &&
				m.content.includes("PARTIALLY complete or unconfirmed"),
		);
		expect(injected).toBeDefined();
	});
});
