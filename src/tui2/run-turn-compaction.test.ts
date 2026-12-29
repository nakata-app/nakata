import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSimpleEnvInfoSync } from "../prompts/system.ts";
import { checkCacheBreak, recordPromptState, resetCacheGuard } from "../provider/cache-guard.ts";
import { resetCustomProvidersCacheForTest } from "../provider/custom-providers.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { appendMessage, createSession, readSession } from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { CompletionRequest } from "../types/core.ts";
import { type RunTurnDeps, resetPreTurnCompactBackoffForTest, runTurn } from "./shared/run-turn.ts";

const roots: string[] = [];
const prevHome = process.env.HOME;
const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
const prevCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
const prevKey = process.env.TEST_RUNTURN_COMPACT_KEY;
const prevNakataEffort = process.env.NAKATA_EFFORT;
const prevSvelkaEffort = process.env.SVELKA_EFFORT;
const prevNakataFallbacks = process.env.NAKATA_FALLBACK_MODELS;
const prevSvelkaFallbacks = process.env.SVELKA_FALLBACK_MODELS;
const prevNakataSmall = process.env.NAKATA_SMALL_FAST_MODEL;
const prevSvelkaSmall = process.env.SVELKA_SMALL_FAST_MODEL;

beforeEach(() => {
	resetPreTurnCompactBackoffForTest();
});

afterEach(() => {
	resetPreTurnCompactBackoffForTest();
	resetCustomProvidersCacheForTest();
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
	if (prevHome === undefined) delete process.env.HOME;
	else process.env.HOME = prevHome;
	if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
	if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
	if (prevCompile === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
	else process.env.SVELKA_COMPILE_INSTRUCTIONS = prevCompile;
	if (prevKey === undefined) delete process.env.TEST_RUNTURN_COMPACT_KEY;
	else process.env.TEST_RUNTURN_COMPACT_KEY = prevKey;
	if (prevNakataEffort === undefined) delete process.env.NAKATA_EFFORT;
	else process.env.NAKATA_EFFORT = prevNakataEffort;
	if (prevSvelkaEffort === undefined) delete process.env.SVELKA_EFFORT;
	else process.env.SVELKA_EFFORT = prevSvelkaEffort;
	if (prevNakataFallbacks === undefined) delete process.env.NAKATA_FALLBACK_MODELS;
	else process.env.NAKATA_FALLBACK_MODELS = prevNakataFallbacks;
	if (prevSvelkaFallbacks === undefined) delete process.env.SVELKA_FALLBACK_MODELS;
	else process.env.SVELKA_FALLBACK_MODELS = prevSvelkaFallbacks;
	if (prevNakataSmall === undefined) delete process.env.NAKATA_SMALL_FAST_MODEL;
	else process.env.NAKATA_SMALL_FAST_MODEL = prevNakataSmall;
	if (prevSvelkaSmall === undefined) delete process.env.SVELKA_SMALL_FAST_MODEL;
	else process.env.SVELKA_SMALL_FAST_MODEL = prevSvelkaSmall;
});

function setupTempEnv(customProviderModel: string) {
	const root = mkdtempSync(join(tmpdir(), "svelka-turn-compact-"));
	roots.push(root);
	const cwd = join(root, "ws");
	process.env.HOME = root;
	process.env.NAKATA_RUNTIME_HOME = root;
	process.env.SVELKA_RUNTIME_HOME = root;
	process.env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	process.env.TEST_RUNTURN_COMPACT_KEY = "sk-test-turn-compact";
	// Hermetic: operator shells export SVELKA_EFFORT=max (and NAKATA_EFFORT) + fallbacks;
	// keep compaction routing deterministic for unit tests.
	delete process.env.NAKATA_EFFORT;
	delete process.env.SVELKA_EFFORT;
	delete process.env.NAKATA_FALLBACK_MODELS;
	delete process.env.SVELKA_FALLBACK_MODELS;
	delete process.env.NAKATA_SMALL_FAST_MODEL;
	delete process.env.SVELKA_SMALL_FAST_MODEL;
	writeFileSync(
		join(root, "custom-providers.json"),
		JSON.stringify({
			providers: {
				"goal-or": {
					baseUrl: "https://openrouter.ai/api/v1",
					apiKeyEnv: "TEST_RUNTURN_COMPACT_KEY",
					stripPrefix: true,
					contextWindow: 1_048_576,
					compactThreshold: 280_000,
					models: [customProviderModel.split("/").slice(1).join("/")],
				},
			},
		}),
	);
	resetCustomProvidersCacheForTest();
	return { root, cwd };
}

function makeDeps(
	cwd: string,
	root: string,
	handle: SessionHandle,
	model: string,
	provider: LLMProvider,
	contextTokens = 0,
) {
	const registry = new ToolRegistry();
	registry.register({
		name: "Echo",
		description: "echo",
		inputSchema: { type: "object", properties: {} },
		readOnly: true,
		concurrencySafe: true,
		execute: async () => ({ content: "ok" }),
	});
	const sessionRef = { current: handle };
	const deps: RunTurnDeps = {
		ctx: { cwd } as RunTurnDeps["ctx"],
		model,
		maxTokens: 1024,
		registry,
		permConfig: { mode: "bypassPermissions" },
		runtime: { signal: new AbortController().signal, settings: {} } as unknown as RunTurnDeps["runtime"],
		setMessages: () => {},
		setContextTokens: (n) => {
			deps.contextTokens = n;
		},
		sessionRef,
		modelRef: { current: model },
		providerRef: { current: provider },
		systemPromptRef: { current: "sys" },
		turnAcRef: { current: null },
		pendingRef: { current: [] },
		contextTokens,
		hooks: { hasAnyHooks: false, run: async () => ({}) } as unknown as RunTurnDeps["hooks"],
		refreshUsage: () => {},
		voiceOutRef: { current: undefined },
		onPermission: async () => "allow",
		speakResponse: () => {},
		isCommandAttempt: () => false,
		setQueued: () => {},
		steering: null,
		rolloverCompactedSession: (_prev, compacted) => {
			const fresh = createSession(cwd, root);
			for (const msg of compacted) appendMessage(fresh, msg);
			sessionRef.current = fresh;
			deps.contextTokens = 10_000;
			return fresh;
		},
	};
	return { deps, sessionRef };
}

describe("TUI2 runTurn compaction & goal loop cache preservation", () => {
	test("multi-tool turn in TUI compacts mid-run at 280K and persists so the next goal turn reuses compacted history", async () => {
		const model = "goal-or/deepseek-v4.1";
		const { root, cwd } = setupTempEnv(model);
		const handle = createSession(cwd, root);
		for (let i = 0; i < 4; i++) {
			appendMessage(handle, { type: "user", content: `prior turn ${i}` });
			appendMessage(handle, { type: "assistant", content: `prior reply ${i} ${"z".repeat(400)}` });
		}

		const requests: CompletionRequest[] = [];
		const summaries: CompletionRequest[] = [];
		let phase = 0;
		const provider: LLMProvider = {
			type: "openai",
			model,
			async *complete(request) {
				requests.push({ ...request, messages: structuredClone(request.messages) });
				phase++;
				if (phase === 1) {
					yield { type: "tool_call", toolCall: { id: "c1", name: "Echo", input: {} } };
					yield { type: "done", stopReason: "tool_use", usage: { input: 290_000, output: 20 } };
					return;
				}
				yield { type: "text", content: "Turn finished." };
				yield { type: "done", stopReason: "end_turn", usage: { input: 28_000, output: 20 } };
			},
			async completeSync(request) {
				summaries.push({ ...request, messages: structuredClone(request.messages) });
				return "<summary>Compacted goal progress</summary>";
			},
			async healthCheck() { return true; },
			async listModels() { return [model]; },
		};

		const { deps } = makeDeps(cwd, root, handle, model, provider);
		await runTurn(deps, "start goal work");
		expect(summaries).toHaveLength(1);
		expect(requests).toHaveLength(2);
		expect(requests[1]!.messages.some((m) => m.content.includes("Compacted goal progress"))).toBe(true);

		// Next /goal continuation turn reads disk directly; no redundant summary and small prefix preserved.
		await runTurn(deps, "[goal check] continue");
		expect(summaries).toHaveLength(1);
		expect(requests).toHaveLength(3);
		expect(requests[2]!.messages.some((m) => m.content.includes("Compacted goal progress"))).toBe(true);
		expect(requests[2]!.messages.some((m) => m.content.includes("prior reply 0"))).toBe(false);
	});

	test("priorCapped (>1200 messages) rolls over to a fresh compacted session without losing raw history", async () => {
		const model = "goal-or/deepseek-v4.1";
		const { root, cwd } = setupTempEnv(model);
		const oldHandle = createSession(cwd, root);
		for (let i = 0; i < 605; i++) {
			appendMessage(oldHandle, { type: "user", content: `step ${i}` });
			appendMessage(oldHandle, { type: "assistant", content: `ok ${i}` });
		}
		// 1210 messages (> 1200 tail cap), total est tokens < 280K.
		const requests: CompletionRequest[] = [];
		const summaries: CompletionRequest[] = [];
		const provider: LLMProvider = {
			type: "openai",
			model,
			async *complete(request) {
				requests.push({ ...request, messages: structuredClone(request.messages) });
				yield { type: "text", content: "Rolled over cleanly." };
				yield { type: "done", stopReason: "end_turn", usage: { input: 12_000, output: 10 } };
			},
			async completeSync(request) {
				summaries.push({ ...request, messages: structuredClone(request.messages) });
				return "<summary>Rolled over summary</summary>";
			},
			async healthCheck() { return true; },
			async listModels() { return [model]; },
		};

		const { deps, sessionRef } = makeDeps(cwd, root, oldHandle, model, provider, 45_000);
		await runTurn(deps, "[goal check] keep going");

		expect(summaries).toHaveLength(1);
		expect(sessionRef.current.id).not.toBe(oldHandle.id);
		expect(readSession(oldHandle.id, cwd, root).length).toBe(1210);
		expect(requests).toHaveLength(1);
		expect(requests[0]!.messages.length).toBeLessThan(20);
		expect(requests[0]!.messages.some((m) => m.content.includes("Rolled over summary"))).toBe(true);
	});

	test("stale small contextTokens after interrupted mid-run compaction still compacts large uncompacted disk history", async () => {
		const model = "goal-or/deepseek-v4.1";
		const { root, cwd } = setupTempEnv(model);
		const handle = createSession(cwd, root);
		for (let i = 0; i < 20; i++) {
			appendMessage(handle, { type: "user", content: `turn ${i}` });
			appendMessage(handle, { type: "assistant", content: `payload-${i}-${"a".repeat(45_000)}` });
		}
		// > 900K chars (> 360K est tokens > 280K threshold), while stale contextTokens is only 35K.
		let summaries = 0;
		const requests: CompletionRequest[] = [];
		const provider: LLMProvider = {
			type: "openai",
			model,
			async *complete(request) {
				requests.push({ ...request, messages: structuredClone(request.messages) });
				yield { type: "text", content: "Compacted first." };
				yield { type: "done", stopReason: "end_turn", usage: { input: 15_000, output: 10 } };
			},
			async completeSync() {
				summaries++;
				return "<summary>Recovered compacted summary</summary>";
			},
			async healthCheck() { return true; },
			async listModels() { return [model]; },
		};

		const { deps } = makeDeps(cwd, root, handle, model, provider, 35_000);
		await runTurn(deps, "resume after interrupt");

		expect(summaries).toBe(1);
		expect(requests).toHaveLength(1);
		expect(requests[0]!.messages.some((m) => m.content.includes("Recovered compacted summary"))).toBe(true);
	});

	test("mid-turn /model switch syncs systemPrompt in liveProvider, forwards reasoningEffort in keepalive snapshot, and notifies cache-guard on pre-turn compaction", async () => {
		const oldModel = "evren-rt/deepseek-v4.1-flash";
		const newModel = "orcache-rt/deepseek/deepseek-v4.1-flash-1214";
		const { root, cwd } = setupTempEnv(newModel);
		const handle = createSession(cwd, root);
		const oldEnv = computeSimpleEnvInfoSync(oldModel);
		const newEnv = computeSimpleEnvInfoSync(newModel);
		const seen: Array<{ model: string; systemPrompt: string; effort?: string }> = [];
		let call = 0;

		const provider: LLMProvider = {
			type: "openai",
			model: oldModel,
			async *complete(request) {
				seen.push({
					model: request.model,
					systemPrompt: request.systemPrompt,
					effort: request.reasoningEffort,
				});
				call++;
				if (call === 1) {
					// Simulate user switching /model mid-turn while a tool runs:
					// applyModel updates systemPromptRef synchronously alongside modelRef.
					yield { type: "tool_call", toolCall: { id: "tc_sw", name: "SwitchModel", input: {} } };
					yield { type: "done", stopReason: "tool_use", usage: { input: 5_000, output: 10 } };
					return;
				}
				yield { type: "text", content: "Switched cleanly." };
				yield { type: "done", stopReason: "end_turn", usage: { input: 5_500, output: 10 } };
			},
			async completeSync() {
				return "<summary>Compacted</summary>";
			},
			async healthCheck() { return true; },
			async listModels() { return [oldModel, newModel]; },
		};

		const { deps } = makeDeps(cwd, root, handle, oldModel, provider, 0);
		deps.systemPromptRef.current = `BASE PROMPT\n\n${oldEnv}`;
		const snapshotRef: NonNullable<RunTurnDeps["keepaliveSnapshotRef"]> = { current: null };
		deps.keepaliveSnapshotRef = snapshotRef;
		deps.registry.register({
			name: "SwitchModel",
			description: "simulate mid-turn model switch",
			inputSchema: { type: "object", properties: {} },
			readOnly: true,
			async execute() {
				deps.systemPromptRef.current = deps.systemPromptRef.current.replace(oldEnv, newEnv);
				deps.modelRef.current = newModel;
				deps.model = newModel;
				return { content: "switched" };
			},
		});

		// Turn 1: starts on oldModel, switches mid-turn to newModel.
		await runTurn(deps, "run tool and switch");
		// Turn 2: runs on newModel with updated systemPromptRef.
		await runTurn(deps, "follow up on new model");

		expect(seen).toHaveLength(3);
		expect(seen[0]!.model).toBe(oldModel);
		expect(seen[0]!.systemPrompt).toContain(oldModel);
		// Call 2 (still inside Turn 1 after mid-turn switch) MUST already carry newModel's systemPrompt,
		// matching Turn 2 byte-for-byte so zero system-prompt cache wipe happens on Turn 2.
		expect(seen[1]!.model).toBe(newModel);
		expect(seen[1]!.systemPrompt).toContain(newModel);
		expect(seen[2]!.model).toBe(newModel);
		expect(seen[2]!.systemPrompt).toBe(seen[1]!.systemPrompt);
		expect(snapshotRef.current?.model).toBe(newModel);
		expect(snapshotRef.current?.systemPrompt).toBe(seen[2]!.systemPrompt);
		expect(snapshotRef.current?.reasoningEffort).toBe("medium");

		// Pre-turn compaction notifies cache-guard so the expected shrink is not logged as a break.
		resetCacheGuard();
		const key = recordPromptState({
			model: newModel,
			system: seen[2]!.systemPrompt,
			firstMessage: "turn-0",
			messages: [{ type: "user", content: "turn-0" }],
		});
		checkCacheBreak(key, 280_000, 0);
		for (let i = 0; i < 20; i++) {
			appendMessage(handle, { type: "user", content: `big-${i}` });
			appendMessage(handle, { type: "assistant", content: "x".repeat(45_000) });
		}
		deps.contextTokens = 290_000;
		await runTurn(deps, "after big growth");
		const afterCompactKey = recordPromptState({
			model: newModel,
			system: seen[2]!.systemPrompt,
			firstMessage: "turn-0",
			messages: [{ type: "system", content: "Compacted" }],
		});
		expect(checkCacheBreak(afterCompactKey, 28_000, 0)).toBeNull();
	});

	test("failed pre-turn compaction surfaces real error, trims oversized tool outputs via Tier-2, and backs off repeat failures", async () => {
		const model = "goal-or/deepseek-v4.1";
		const { root, cwd } = setupTempEnv(model);
		const handle = createSession(cwd, root);
		// Bloated tool outputs (> 280K est tokens) so pre-turn compact triggers and Tier-2 can trim cleanly.
		for (let i = 0; i < 12; i++) {
			appendMessage(handle, {
				type: "assistant",
				content: `read ${i}`,
				toolCalls: [{ id: `tc-${i}`, name: "Read", input: { path: `f${i}.ts` } }],
			});
			appendMessage(handle, {
				type: "tool_result",
				toolCallId: `tc-${i}`,
				toolName: "Read",
				content: `header-${i}\n${"x".repeat(65_000)}\ntail-${i}`,
			});
		}

		let summaryCalls = 0;
		const engineEvents: Array<{ type: string; toolResult?: { content: string; isError?: boolean } }> = [];
		const provider: LLMProvider = {
			type: "openai",
			model,
			async *complete() {
				yield { type: "text", content: "Answered." };
				yield { type: "done", stopReason: "end_turn", usage: { input: 20_000, output: 10 } };
			},
			async completeSync() {
				summaryCalls++;
				throw new Error("429 usage limit exhausted");
			},
			async healthCheck() { return true; },
			async listModels() { return [model]; },
		};

		const { deps } = makeDeps(cwd, root, handle, model, provider, 300_000);
		deps.onEngineEvent = (ev) => {
			engineEvents.push(ev as (typeof engineEvents)[number]);
		};
		await runTurn(deps, "durum ne oldu");

		const compactErr = engineEvents.find((e) => e.type === "tool_result" && e.toolResult?.isError);
		expect(compactErr?.toolResult?.content).toContain("429 usage limit exhausted");
		expect(compactErr?.toolResult?.content).toContain("Tier-2");
		expect(deps.contextTokens).toBeLessThan(100_000);
		const diskAfterTier2 = readSession(handle.id, cwd, root);
		expect(diskAfterTier2.some((m) => m.type === "tool_result" && m.content.includes("truncated"))).toBe(true);

		// Separate session with non-trimmable prose still > 280K verifies backoff skips hammering the failing model on turn 2.
		const proseHandle = createSession(cwd, root);
		for (let i = 0; i < 20; i++) {
			appendMessage(proseHandle, { type: "user", content: `q ${i}` });
			appendMessage(proseHandle, { type: "assistant", content: `prose-${i}-${"w".repeat(38_000)}` });
		}
		summaryCalls = 0;
		engineEvents.length = 0;
		const { deps: proseDeps } = makeDeps(cwd, root, proseHandle, model, provider, 290_000);
		proseDeps.onEngineEvent = (ev) => {
			engineEvents.push(ev as (typeof engineEvents)[number]);
		};
		await runTurn(proseDeps, "first prose turn");
		const firstFailures = engineEvents.filter((e) => e.type === "tool_result" && e.toolResult?.isError);
		expect(firstFailures).toHaveLength(1);
		expect(firstFailures[0]!.toolResult!.content).toContain("429 usage limit exhausted");
		const callsAfterTurn1 = summaryCalls;
		expect(callsAfterTurn1).toBeGreaterThan(0);

		// Immediate follow-up turn must respect backoff: zero new summary calls and zero repeated Compact failure card.
		engineEvents.length = 0;
		proseDeps.contextTokens = 290_000;
		await runTurn(proseDeps, "second prose turn");
		expect(summaryCalls).toBe(callsAfterTurn1);
		expect(engineEvents.some((e) => e.type === "tool_result" && e.toolResult?.isError)).toBe(false);
	});
});
