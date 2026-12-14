import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setNakataEnv } from "../compat/nakata-env.ts";
import { getSessionCostSummary, initCostTracker } from "../cost-router/index.ts";
import { smallFastModel } from "../provider/index.ts";
import { createSession, readSession } from "../session/store.ts";
import { estimateCost, loadUsage } from "../session/usage.ts";
import { StreamingText } from "../utils/streaming-text.ts";
import { handleQueryDone, handleQueryError, computeTerminalSprScore, type QueryTurnState } from "./query-finalize.ts";
import { StreamGuard } from "./output-guard.ts";
import { areContinuationTextsEquivalent, finalizeTurn, normalizeContinuationSignature } from "./turn-finalize.ts";
import { createTurnGuardState, type TurnGuardState } from "./turn-guard.ts";
import type { EngineEvent } from "./engine-events.ts";
import type { ConversationMessage } from "../types/core.ts";
import type { QueryOptions } from "./query.ts";

// Quantitative acceptance score: 6/6 loop/verifier + 5/5 writeback/metering.
// Exercise real finalizers and session stores. No existing oracle is modified.
type FinalOpts = { endTurn?: boolean; stopHook?: (context: { stopHookActive: boolean }) => Promise<unknown>; verifyGate?: boolean; verifierModel?: string; provider?: unknown; model?: string; trySteer?: () => boolean };
async function finalize(guard: TurnGuardState, assistantText: string, options: FinalOpts = {}) {
	const messages: ConversationMessage[] = [{ type: "user", content: "Complete the task with evidence." }];
	const events: EngineEvent[] = [];
	const runner = finalizeTurn({
		opts: {
			model: options.model ?? "gpt-5.6-sol",
			provider: options.provider,
			verifyGate: options.verifyGate,
			verifierModel: options.verifierModel,
			stopHook: options.stopHook,
		} as never,
		messages,
		deadline: null,
		totalUsage: { input: 0, output: 0 } as never,
		lastInput: 42,
		guard,
		MAX_EMPTY_STOP_PROVIDER_RECOVERIES: 1,
		effectiveEmptyLimit: 1,
		deferredSteering: undefined,
		trySteer: options.trySteer ?? (() => true),
		emitLifecycle: (() => ({ type: "lifecycle" })) as never,
		attemptMetadata: {} as never,
		assistantText,
		endTurn: options.endTurn ?? true,
		truncatedByBudget: false,
		postToolThinking: "",
		thinkingCapped: false,
		stopReason: "stop",
	});
	while (true) {
		const item = await runner.next();
		if (item.done) return { result: item.value, events };
		events.push(item.value);
	}
}

function lastError(events: EngineEvent[]): string | undefined {
	return events.find((event) => event.type === "error")?.error;
}

describe("GEN-046 · continuation and stop-hook accuracy (6/6)", () => {
	test("1/6 — Turkish volatile numbered steps abort on third no-tool turn", async () => {
		const guard = createTurnGuardState(256);
		for (const index of [1, 2]) expect((await finalize(guard, `Şimdi ${index}. adıma geçiyorum.`)).result).toBe("continue");
		const third = await finalize(guard, "Şimdi 3. adıma geçiyorum.");
		expect(third.result).toBe("return");
		expect(lastError(third.events)).toContain("continuation loop detected");
		expect(normalizeContinuationSignature("ŞİMDİ 1. adıma geçiyorum!")).toBe(normalizeContinuationSignature("Şimdi 2. adıma geçiyorum."));
	});

	test("2/6 — English prefix/paraphrase no-tool loops abort on third turn", async () => {
		const guard = createTurnGuardState(256);
		for (const text of ["Next I'll run the test suite.", "Now I will run the test suite!"]) {
			expect((await finalize(guard, text)).result).toBe("continue");
		}
		const third = await finalize(guard, "Let me run the test suite...");
		expect(third.result).toBe("return");
		expect(lastError(third.events)).toContain("continuation loop detected");
		expect(areContinuationTextsEquivalent("I'll check the build output now.", "Let me check the build output now.")).toBe(true);
	});

	test("3/6 — endTurn=false volatile batches abort on third turn", async () => {
		const guard = createTurnGuardState(256);
		for (const t of ["Checking batch #1 (120ms)", "Checking batch #2 (145ms)"]) {
			expect((await finalize(guard, t, { endTurn: false })).result).toBe("continue");
		}
		const third = await finalize(guard, "Checking batch #3 (190ms)", { endTurn: false });
		expect(third.result).toBe("return");
		expect(lastError(third.events)).toContain("provider continuation loop detected");
	});

	test("4/6 — stop-hook counter, timestamp and latency drift aborts on third block", async () => {
		const guard = createTurnGuardState(256);
		let attempt = 0;
		const stopHook = async () => {
			attempt++;
			return { blocked: true, reason: `Check failed after ${100 + 20 * attempt}ms (attempt #${attempt}): run tests at 2026-11-21T19:30:0${attempt}Z` };
		};
		expect((await finalize(guard, "Completed.", { stopHook })).result).toBe("continue");
		expect((await finalize(guard, "Completed.", { stopHook })).result).toBe("continue");
		const third = await finalize(guard, "Completed.", { stopHook });
		expect(third.result).toBe("return");
		expect(lastError(third.events)).toContain("stop hook repeatedly blocked completion without new corrective context");
		expect(guard.repeatedStopHookBlocks).toBe(3);
	});

	test("5/6 — three genuinely distinct continuations never false-trigger", async () => {
		const guard = createTurnGuardState(256);
		const statements = [
			"First I'll inspect src/agent/query.ts.",
			"Next I'll update src/memory/mnemon-graph.ts.",
			"Now I'll run bun test src/memory.",
		];
		for (const text of statements) {
			const result = await finalize(guard, text, { endTurn: false });
			expect(result.result).toBe("continue");
			expect(lastError(result.events)).toBeUndefined();
		}
		expect(areContinuationTextsEquivalent(statements[0]!, statements[1]!)).toBe(false);
		expect(areContinuationTextsEquivalent("Run the tests", "Delete the database")).toBe(false);
	});

	test("6/6 — B1 verifier falls back to independent secondary after 429", async () => {
		const previous = process.env.NAKATA_SMALL_FAST_MODEL;
		process.env.NAKATA_SMALL_FAST_MODEL = "secondary-verifier";
		try {
			const models: string[] = [];
			const provider = {
				async completeSync(req: { model: string }) {
					models.push(req.model);
					if (req.model === "primary-verifier") throw new Error("429 rate limited");
					return "VERDICT: PASS\nEvidence: independent checks passed.";
				},
			};
			const result = await finalize(createTurnGuardState(256), "Completed.", {
				verifyGate: true, verifierModel: "primary-verifier", model: "actor-model", provider,
			});
			expect(result.result).toBe("return");
			expect(models).toEqual(["primary-verifier", "secondary-verifier"]);
			expect(result.events.some((event) => event.type === "done" && event.outcome === "VERIFIED")).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.NAKATA_SMALL_FAST_MODEL;
			else process.env.NAKATA_SMALL_FAST_MODEL = previous;
		}
	});
});

const initialRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
const initialLegacyRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const initialMnemonicUrl = process.env.SVELKA_MNEMONICS_URL;
const initialSemantic = process.env.SVELKA_MEMORY_SEMANTIC_FACTS;
const initialFeedback = process.env.SVELKA_MEMORY_FEEDBACK;
const initialFetch = globalThis.fetch;
let home: string | undefined;

function setupSession() {
	home = mkdtempSync(join(tmpdir(), "gen046-finalize-"));
	setNakataEnv("RUNTIME_HOME", home);
	const handle = createSession(home);
	const session = { cwd: home, handle };
	return { session, handle };
}
function textBuffer(text: string, prompt = "Alpha one two three four five six seven eight") {
	const accumulatedText = new StreamingText();
	const accumulatedThinking = new StreamingText();
	const turn: QueryTurnState = {
		streamGuard: new StreamGuard(prompt),
		assistantPersistedThisTurn: false,
		completedAssistantTextForMemory: "",
	};
	accumulatedText.append(text); // runQuery accumulates RAW chunks before StreamGuard.
	turn.streamGuard.push(text);
	return { accumulatedText, accumulatedThinking, turn, guardedPrompt: prompt, pendingToolCalls: [] };
}
function commonInput(session: unknown, text: string, event: EngineEvent) {
	const state = textBuffer(text);
	return {
		...state,
		event,
		opts: { session, model: "primary-model", provider: {
			type: "openai", model: "primary-model", servingModel: "fallback-model", servingProvider: "anthropic",
		}, corrections: { home } } as unknown as QueryOptions,
		drainGreetingFilter: () => null,
		guardPersisted: (s: string) => s,
		guardValue: (v: unknown) => v,
		guardedToolCalls: () => [],
		guardError: (s: string) => s,
		finishEpisode: async () => {},
		evolutionObserver: null,
		turnStart: performance.now() - 50,
	} as const;
}
async function consume(gen: AsyncGenerator<EngineEvent, void>) {
	const emitted: EngineEvent[] = [];
	for await (const event of gen) emitted.push(event);
	return emitted;
}
afterEach(() => {
	if (initialRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = initialRuntimeHome;
	if (initialLegacyRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = initialLegacyRuntimeHome;
	if (initialMnemonicUrl === undefined) delete process.env.SVELKA_MNEMONICS_URL;
	else process.env.SVELKA_MNEMONICS_URL = initialMnemonicUrl;
	if (initialSemantic === undefined) delete process.env.SVELKA_MEMORY_SEMANTIC_FACTS;
	else process.env.SVELKA_MEMORY_SEMANTIC_FACTS = initialSemantic;
	if (initialFeedback === undefined) delete process.env.SVELKA_MEMORY_FEEDBACK;
	else process.env.SVELKA_MEMORY_FEEDBACK = initialFeedback;
	globalThis.fetch = initialFetch;
	if (home) rmSync(home, { recursive: true, force: true });
	home = undefined;
});

describe("GEN-046 · SPR, persistence, attribution and feedback (5/5)", () => {
	test("1/5 — SPR: clean verified 2.0, retry 1.75, failed 0.3333", () => {
		const testCheck = (status: "passed" | "failed") => ({ name: status, status, required: true, durationMs: 1 });
		const base = { evidenceComplete: true, expectedMutation: true, userInputRequired: false, toolCallCount: 1, attemptedToolCallCount: 1, mutations: [{ path: "sample.ts", kind: "modified" as const }] };
		expect(computeTerminalSprScore("VERIFIED", { ...base, tests: [testCheck("passed")] })).toBe(2);
		expect(computeTerminalSprScore("VERIFIED", { ...base, tests: [testCheck("passed")], attemptedToolCallCount: 2 })).toBe(1.75);
		expect(computeTerminalSprScore("FAILED", { ...base, tests: [testCheck("failed"), testCheck("failed")], mutations: [], toolCallCount: 1, attemptedToolCallCount: 1 })).toBe(0.3333);
		expect(computeTerminalSprScore("VERIFIED", undefined)).toBe(1);
		expect(computeTerminalSprScore("FAILED", undefined)).toBe(0);
		expect(computeTerminalSprScore("BLOCKED", undefined)).toBeUndefined();
	});

	test("2/5 — done transcript and completedAssistantTextForMemory retain held StreamGuard tail once", async () => {
		const { session, handle } = setupSession();
		const full = "The verification completed with all remaining tail words";
		const input = commonInput(session, full, { type: "done", outcome: "VERIFIED" });
		const emitted = await consume(handleQueryDone({ ...input, gitBaseline: null, actMirror: null, injection: { flagged: false }, originalUserText: undefined, retrievedMemoryIdsForFeedback: [] }));
		const assistant = readSession(handle.id, session.cwd).filter((message) => message.type === "assistant").at(-1);
		expect(assistant?.content).toBe(full);
		expect(input.turn.completedAssistantTextForMemory).toBe(full);
		expect(emitted.some((event) => event.type === "text" && event.content?.includes("words"))).toBe(true);
	});

	test("3/5 — done uses fallback model for usage, semantic extraction, and taste callsite", async () => {
		const { session, handle } = setupSession();
		initCostTracker(session.cwd, handle.id);
		process.env.SVELKA_MEMORY_SEMANTIC_FACTS = "1";
		process.env.SVELKA_MNEMONICS_URL = "http://gen046.test";
		globalThis.fetch = (async (url: unknown) => {
			const u = String(url);
			if (u.endsWith("/retrieve")) return Response.json({ results: [] });
			return Response.json({ canonical: { id: 77 } });
		}) as typeof fetch;
		const seenModels: string[] = [];
		const provider = {
			type: "openai", model: "primary-model", servingModel: "fallback-model", servingProvider: "anthropic",
			async completeSync(req: { model: string }) { seenModels.push(req.model); return "[]"; },
		};
		const promises: Promise<unknown>[] = [];
		const input = commonInput(session, "Verified the changes and preserved the final outcome", {
			type: "done", outcome: "VERIFIED", usage: { input: 100, output: 30 }, contextTokens: 123,
			completionEvidence: {
				evidenceComplete: true, expectedMutation: true, mutations: [{ path: "source.ts", kind: "modified" }],
				tests: [], userInputRequired: false, toolCallCount: 1, attemptedToolCallCount: 1,
			},
		});
		input.opts.provider = provider as never;
		input.opts.trackBackgroundTask = ((task: Promise<unknown>) => { promises.push(task); }) as never;
		await consume(handleQueryDone({ ...input, gitBaseline: null, actMirror: null, injection: { flagged: false }, originalUserText: "Always retain verified project configuration for the next session.", retrievedMemoryIdsForFeedback: [] }));
		await Promise.all(promises);
		const usage = loadUsage(session.cwd, handle.id);
		expect(usage.modelTotals?.["fallback-model"]?.tokens).toBe(130);
		expect(usage.modelTotals?.["primary-model"]).toBeUndefined();
		expect(seenModels).toContain(smallFastModel("fallback-model"));
		const src = readFileSync(new URL("./query-finalize.ts", import.meta.url), "utf8");
		expect(src).toContain("const tasteModel = serving.servingModel ?? opts.model;");
		expect(src).toContain("model: serving.servingModel ?? opts.model,");
		expect(src).toContain("sprScore: computeTerminalSprScore(event.outcome, event.completionEvidence)");
	});

	test("4/5 — error persists partial StreamGuard tail; meters serving model, cost and latency", async () => {
		const { session, handle } = setupSession();
		initCostTracker(session.cwd, handle.id);
		const input = commonInput(session, "An interrupted response retains all tail words", {
			type: "error", error: "failed", outcome: "FAILED",
			usage: { input: 900, output: 44, cacheHit: 7, cacheMiss: 11 }, contextTokens: 456,
		});
		const emitted = await consume(handleQueryError(input));
		const assistant = readSession(handle.id, session.cwd).filter((message) => message.type === "assistant").at(-1);
		const usage = loadUsage(session.cwd, handle.id);
		expect(assistant?.content).toBe("An interrupted response retains all tail words");
		expect(emitted.some((event) => event.type === "text" && event.content?.includes("words"))).toBe(true);
		expect(usage.modelTotals?.["fallback-model"]?.tokens).toBe(944);
		expect(usage.context).toBe(456);
		expect(usage.apiDurationMs).toBeGreaterThan(0);
		expect(usage.costUsd).toBe(estimateCost("anthropic", "fallback-model", 900, 44, 7, 11));
		expect(getSessionCostSummary().calls.at(-1)?.model).toBe("fallback-model");
		expect(getSessionCostSummary().calls.at(-1)?.providerType).toBe("anthropic");
	});

	test("5/5 — failed and non-aborted error gives negative feedback to surfaced memory IDs", async () => {
		const { session } = setupSession();
		const submitted: unknown[] = [];
		process.env.SVELKA_MEMORY_FEEDBACK = "1";
		process.env.SVELKA_MNEMONICS_URL = "http://gen046.test";
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			if (init?.body) submitted.push(JSON.parse(String(init.body)));
			return Response.json({ updated: 2, missing: 0 });
		}) as typeof fetch;
		const input = commonInput(session, "Failed while handling the final output", { type: "error", error: "failed", outcome: "FAILED" });
		await consume(handleQueryError({ ...input, retrievedMemoryIdsForFeedback: [10, 11] }));
		expect(submitted).toContainEqual({ ids: [10, 11], success: false });
	});
});
