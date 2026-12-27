import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCustomProvidersCacheForTest } from "../provider/custom-providers.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { appendMessage, createSession, readSession } from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { CompletionRequest } from "../types/core.ts";
import { type RunTurnDeps, runTurn } from "./shared/run-turn.ts";

const roots: string[] = [];
const prevHome = process.env.HOME;
const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
const prevCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
const prevKey = process.env.TEST_RUNTURN_COMPACT_KEY;

afterEach(() => {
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
});
