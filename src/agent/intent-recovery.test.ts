import { expect, test } from "bun:test";
import { compileInstruction } from "../instruction-compiler/compiler.ts";
import { newTaskState } from "../instruction-compiler/state.ts";
import type { SemanticDelta, Tagged } from "../instruction-compiler/types.ts";
import { buildAutoResumePlist } from "../orchestration/auto-resume-scheduler.ts";
import { withRetry } from "./retry.ts";
import { withFallback } from "./fallback.ts";
import { runAgent } from "./engine.ts";
import type { CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { engineEventToTurnEvent } from "../tui2/adapter.ts";
import { applyEngineEvent } from "../tui2/shared/reducer.ts";
import type { DisplayMessage } from "../tui2/shared/types.ts";
import type { EngineEvent } from "./engine.ts";
import { createSessionMemoryProvider } from "../instruction-compiler/state.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCheckpoint, writeCheckpoint, type Checkpoint } from "../orchestration/checkpoint.ts";

const delta: SemanticDelta = { iterationTypes: ["CONTINUE"], addConstraints: [], removeConstraints: [], addPreferences: [], addNonGoals: [], preserve: [], currentInstruction: "continue", references: [], uncertainties: [], confidence: 1 };
const tagged = (value: string, source: Tagged["source"] = "user"): Tagged => ({ id: value, value, source, createdAt: new Date().toISOString(), sinceVersion: 1, confidence: 1 });
const request: CompletionRequest = { model: "mock", systemPrompt: "Keep the original goal", messages: [{ type: "user", content: "Fix login without changing the UI" }], tools: [], maxTokens: 10 };
function provider(complete: LLMProvider["complete"]): LLMProvider {
	return { type: "openai" as never, model: "mock", complete, completeSync: async () => "", healthCheck: async () => true, listModels: async () => [] };
}

test("continuation retains success conditions, non-goals, and uncertainty without promoting inference", () => {
	const state = newTaskState("Fix login");
	state.acceptanceCriteria.push(tagged("Existing accounts can sign in"));
	state.explicitNonGoals.push(tagged("Do not redesign"));
	state.constraints.push(tagged("Replace authentication", "inference"));
	state.assumptions.push(tagged("Sessions use cookies", "inference"));
	state.uncertainties.push(tagged("Which account type fails?", "inference"));
	const text = compileInstruction({ rawUserInput: "devam", taskState: state, delta }).text;
	expect(text).toContain("Existing accounts can sign in");
	expect(text).toContain("Do not redesign");
	expect(text).toContain("[inference] Replace authentication");
	expect(text).toContain("Sessions use cookies");
	expect(text).toContain("Which account type fails?");
	expect(text).toContain("not user authorization");
});

test("scheduled continuation pins its own session instead of the most recent conversation", () => {
	const xml = buildAutoResumePlist({ sessionId: "00000000-0000-4000-8000-000000000101", cwd: "/tmp", bin: "/b", delaySeconds: 60 });
	expect(xml).toContain("<string>--resume</string>\n\t\t<string>00000000-0000-4000-8000-000000000101</string>");
	expect(xml).not.toContain("<string>--continue</string>");
});

test("waiting metadata does not prevent a configured backup provider from answering", async () => {
	const primary = withRetry(provider(async function* () { yield { type: "error", status: 429, retryAfterMs: 5 }; }), { maxRetries: 1 });
	let backupCalls = 0;
	const backup = provider(async function* () { backupCalls++; yield { type: "text", content: "Recovered" }; yield { type: "done", stopReason: "stop" }; });
	const output = [];
	for await (const event of withFallback([primary, backup]).complete(request)) output.push(event);
	expect(backupCalls).toBe(1);
	expect(output.filter(e => e.type === "text").map(e => e.content)).toEqual(["Recovered"]);
	expect(output.some(e => e.type === "error")).toBe(false);
});

test("long rate limits publish their full wait and cancellation sends no new request", async () => {
	let calls = 0;
	const controller = new AbortController();
	const wrapped = withRetry(provider(async function* () { calls++; yield { type: "error", status: 429, retryAfterMs: 600_000 }; }));
	const stream = wrapped.complete({ ...request, signal: controller.signal });
	const first = await stream.next();
	expect(first.value).toMatchObject({ type: "retry_wait", status: 429 });
	expect(first.value?.retryAfterMs).toBeGreaterThan(590_000);
	controller.abort();
	for await (const _event of stream) { /* drain cancellation */ }
	expect(calls).toBe(1);
});

test("retry retains the exact request and shows waiting without duplicating assistant output", async () => {
	const requests: CompletionRequest[] = [];
	const wrapped = withRetry(provider(async function* (req) {
		requests.push(req);
		if (requests.length === 1) yield { type: "error", status: 429, retryAfterMs: 20 };
		else { yield { type: "text", content: "Fixed" }; yield { type: "done", stopReason: "stop" }; }
	}));
	const output = [];
	for await (const event of runAgent({ ...request, provider: wrapped, executeTool: async () => ({ content: "ok" }) })) output.push(event);
	expect(requests).toHaveLength(2);
	expect(requests[0]).toBe(requests[1]);
	expect(output.some(e => e.type === "activity" && e.activity?.message.includes("Waiting"))).toBe(true);
	expect(output.filter(e => e.type === "text").map(e => e.content)).toEqual(["Fixed"]);
	expect(output.some(e => e.type === "error")).toBe(false);
});

test("repeated wait updates occupy one row in both production display paths", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1024 });
	let display: DisplayMessage[] = [];
	for (let seconds = 120; seconds >= 0; seconds--) {
		const event: EngineEvent = { type: "activity", activity: { id: "retry-wait-1", phase: "recovering", message: `Bekleniyor: ${seconds}` } };
		const mapped = engineEventToTurnEvent(event);
		if (mapped) state.apply(mapped);
		display = applyEngineEvent(display, event);
	}
	expect(state.snapshot().rows).toHaveLength(1);
	expect(state.snapshot().rows[0]?.content).toBe("Bekleniyor: 0");
	expect(display).toHaveLength(1);
});

test("a legitimate cooldown can exceed the provider execution timeout", async () => {
	const previous = process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS;
	process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS = "15";
	try {
		let calls = 0;
		const wrapped = withRetry(provider(async function* () {
			if (++calls === 1) yield { type: "error", status: 429, retryAfterMs: 50 };
			else { yield { type: "text", content: "done" }; yield { type: "done", stopReason: "stop" }; }
		}));
		const output: EngineEvent[] = [];
		for await (const event of runAgent({ ...request, provider: wrapped, executeTool: async () => ({ content: "ok" }) })) output.push(event);
		expect(calls).toBe(2);
		expect(output.some(e => e.type === "done")).toBe(true);
		expect(output.some(e => e.type === "error")).toBe(false);
	} finally {
		if (previous === undefined) delete process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS;
		else process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS = previous;
	}
});

test("waiting does not bypass the overall run budget or call the provider again", async () => {
	let calls = 0;
	const wrapped = withRetry(provider(async function* () { calls++; yield { type: "error", status: 429, retryAfterMs: 30 }; }));
	const output: EngineEvent[] = [];
	for await (const event of runAgent({ ...request, provider: wrapped, maxMs: 10, executeTool: async () => ({ content: "ok" }) })) output.push(event);
	expect(calls).toBe(1);
	expect(output.find(e => e.type === "error")?.error).toContain("time limit");
	expect(output.find(e => e.type === "error")?.messages?.[0]?.content).toBe(request.messages[0]?.content);
});

test("fresh readers recover the original task and checkpoint after a failed replacement", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-intent-recovery-"));
	const previous = process.env.HOME;
	process.env.HOME = home;
	try {
		const memory = createSessionMemoryProvider("00000000-0000-4000-8000-000000000101");
		const state = newTaskState("Fix login without redesign");
		state.acceptanceCriteria.push(tagged("Existing accounts can sign in"));
		memory.saveTaskState(home, state);
		const now = new Date().toISOString();
		const checkpoint: Checkpoint = { sessionId: "00000000-0000-4000-8000-000000000101", status: "scheduled", createdAt: now, updatedAt: now, totalTurns: 2, currentRunTurns: 2, stopReason: { kind: "provider_error", message: "429", attempt: 1 }, summary: state.goalPrimary, pendingWork: "Verify the login fix" };
		writeCheckpoint(home, checkpoint);
		// Serialization can fail (e.g. an accidental cyclic runtime value). A
		// failed save must leave the last complete durable record recoverable.
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		expect(() => memory.saveTaskState(home, { ...state, goalPrimary: cycle as never })).toThrow();
		expect(() => writeCheckpoint(home, { ...checkpoint, summary: cycle as never })).toThrow();
		const restored = createSessionMemoryProvider("00000000-0000-4000-8000-000000000101").getActiveTask(home);
		expect(restored?.goalPrimary).toBe(state.goalPrimary);
		expect(restored?.acceptanceCriteria[0]?.value).toBe("Existing accounts can sign in");
		expect(readCheckpoint(home, checkpoint.sessionId)?.pendingWork).toBe("Verify the login fix");
		expect(createSessionMemoryProvider("other-session").getActiveTask(home)).toBeNull();
	} finally {
		if (previous === undefined) delete process.env.HOME;
		else process.env.HOME = previous;
		rmSync(home, { recursive: true, force: true });
	}
});
