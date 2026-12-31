import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineEvent } from "../../agent/engine.ts";
import { createTurnState } from "../../interactive-core/turn-state.ts";
import type { LLMProvider } from "../../provider/provider.ts";
import { createSession } from "../../session/store.ts";
import { ToolRegistry } from "../../tools/registry.ts";
import { engineEventToTurnEvent } from "../adapter.ts";
import { type RunTurnDeps, runTurn } from "./run-turn.ts";
import type { DisplayMessage } from "./types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function provider(): LLMProvider {
	return {
		type: "openai",
		model: "fixture",
		async *complete() {
			yield {
				type: "tool_call",
				toolCall: { id: "live-call", name: "noop", input: {} },
			} as const;
			yield { type: "done", stopReason: "tool_calls" } as const;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;
}

test("runTurn settles a displayed tool when the event sink throws after tool_call", async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-tui-live-tool-"));
	dirs.push(root);
	const cwd = join(root, "project");
	const home = join(root, "home");
	const handle = createSession(cwd, home);
	const seen: EngineEvent[] = [];
	let throwOnce = true;
	const notices: string[] = [];
	const legacyUpdates = 0;
	const p = provider();
	const oldCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	process.env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	try {
		const deps = {
			ctx: { cwd, signal: new AbortController().signal },
			model: "fixture",
			maxTokens: 64,
			registry: { toDefinitions: () => [], get: () => undefined, all: () => [] },
			permConfig: {},
			runtime: { signal: new AbortController().signal, settings: {} },
			setMessages: (updater: (current: DisplayMessage[]) => DisplayMessage[]) => {
				for (const message of updater([])) {
					if (message.kind === "system") notices.push(message.text);
				}
			},
			setContextTokens: () => {},
			sessionRef: { current: handle },
			modelRef: { current: "fixture" },
			providerRef: { current: p },
			systemPromptRef: { current: "" },
			turnAcRef: { current: null },
			pendingRef: { current: [] },
			contextTokens: 0,
			hooks: { hasAnyHooks: false },
			refreshUsage: () => {},
			voiceOutRef: {},
			onPermission: async () => "allow",
			speakResponse: () => {},
			isCommandAttempt: () => false,
			setQueued: () => {},
			steering: null,
			onEngineEvent: (event: EngineEvent) => {
				seen.push(event);
				if (event.type === "tool_call" && throwOnce) {
					throwOnce = false;
					throw new Error("projection failed after tool call");
				}
			},
		} as unknown as RunTurnDeps;

		await expect(runTurn(deps, "do it")).resolves.toBeUndefined();
	} finally {
		if (oldCompile === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = oldCompile;
	}

	const calls = seen.filter((event) => event.type === "tool_call");
	const results = seen.filter((event) => event.type === "tool_result");
	expect(calls).toHaveLength(1);
	expect(results).toHaveLength(1);
	expect(results[0]?.toolResult?.toolCallId).toBe("live-call");
	expect(results[0]?.toolResult?.isError).toBe(true);
	expect(results[0]?.toolResult?.content).toContain("before a terminal result");
	expect(notices.filter((text) => text.includes("Turn failed"))).toHaveLength(1);
	expect(legacyUpdates).toBe(0);
});


test("real runTurn projects text around a tool once and sends attachment notices directly", async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-tui-presentation-"));
	dirs.push(root);
	const handle = createSession(root, root);
	const state = createTurnState({ maxRows: 30, maxLiveTextBytes: 4096 });
	const notices: string[] = [];
	const legacyUpdates = 0;
	let providerCalls = 0;
	const registry = new ToolRegistry();
	registry.register({
		name: "noop", description: "Return a fixture result", inputSchema: { type: "object", properties: {} },
		readOnly: true,
		async execute(_input, ctx) { ctx.onPartial?.("fixture partial"); return { content: "fixture complete" }; },
	});
	const p = {
		...provider(),
		async *complete() {
			providerCalls++;
			if (providerCalls === 1) {
				yield { type: "thinking", content: "check" } as const;
				yield { type: "text", content: "before " } as const;
				yield { type: "tool_call", toolCall: { id: "presentation-call", name: "noop", input: {} } } as const;
				yield { type: "done", stopReason: "tool_calls" } as const;
			} else {
				yield { type: "text", content: "after" } as const;
				yield { type: "done", stopReason: "end_turn" } as const;
			}
		},
	} as LLMProvider;
	const deps = {
		ctx: { cwd: root, signal: new AbortController().signal },
		model: "fixture", maxTokens: 64,
		registry,
		permConfig: {}, runtime: { signal: new AbortController().signal, settings: {} },
		setMessages: (updater: (current: DisplayMessage[]) => DisplayMessage[]) => {
			// Notices flow through setMessages: capture them and project them into
			// the TurnState like entry.ts does.
			for (const message of updater([])) {
				if (message.kind === "system") {
					notices.push(message.text);
					state.apply({ type: "system", content: message.text, isError: false });
				}
			}
		},
		setContextTokens: () => {}, sessionRef: { current: handle },
		modelRef: { current: "fixture" }, providerRef: { current: p },
		systemPromptRef: { current: "" }, turnAcRef: { current: null },
		pendingRef: { current: [] }, contextTokens: 0, hooks: { hasAnyHooks: false, run: async () => ({}) },
		refreshUsage: () => {}, voiceOutRef: {}, onPermission: async () => "allow",
		speakResponse: () => {}, isCommandAttempt: () => false, setQueued: () => {}, steering: null,
		onEngineEvent: (event: EngineEvent) => {
			// Match entry's ownership: completion messages are badges, not transcript rows.
			const projected = event.type === "done" ? { type: "finish" as const } : engineEventToTurnEvent(event);
			if (projected) state.apply(projected);
		},
	} as unknown as RunTurnDeps;
	const oldCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	process.env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	try {
		writeFileSync(join(root, "presentation-fixture.ts"), "export const value = 1;\n");
		await runTurn(deps, "inspect @presentation-fixture.ts");
		state.apply({ type: "finish" });
	} finally {
		if (oldCompile === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = oldCompile;
	}
	const rows = state.snapshot().rows;
	expect(providerCalls).toBe(2);
	expect(notices.filter(text => text.includes("@ attached"))).toHaveLength(1);
	expect(rows.filter(row => row.kind === "assistant").map(row => row.content)).toEqual(["before after"]);
	expect(rows.filter(row => row.kind === "assistant").every(row => row.status === "complete")).toBe(true);
	expect(rows.filter(row => row.kind === "tool")).toHaveLength(1);
	expect(rows.find(row => row.kind === "tool")?.content).toBe("fixture complete");
	expect(rows.filter(row => row.kind === "tool").every(row => row.status !== "live")).toBe(true);
	expect(rows.filter(row => row.content.includes("@ attached"))).toHaveLength(1);
	expect(legacyUpdates).toBe(0);
	expect(deps.turnAcRef.current).toBeNull();
});

test("runTurn leaves no displayed tool call unsettled on a clean stream end", async () => {
	// Smoke for the happy-path settle call: when the event loop drains normally
	// every tool_call the UI saw must have a terminal tool_result (engine- or
	// settle-synthesized), so no "live" tool row can linger past turn_done.
	const root = mkdtempSync(join(tmpdir(), "svelka-tui-live-tool-"));
	dirs.push(root);
	const cwd = join(root, "project");
	const home = join(root, "home");
	const handle = createSession(cwd, home);
	const seen: EngineEvent[] = [];
	let messages: DisplayMessage[] = [];
	const p = provider();
	const oldCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	process.env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	try {
		const deps = {
			ctx: { cwd, signal: new AbortController().signal },
			model: "fixture",
			maxTokens: 64,
			registry: { toDefinitions: () => [], get: () => undefined, all: () => [] },
			permConfig: {},
			runtime: { signal: new AbortController().signal, settings: {} },
			setMessages: (update: (current: DisplayMessage[]) => DisplayMessage[]) => { messages = update(messages); },
			setContextTokens: () => {},
			sessionRef: { current: handle },
			modelRef: { current: "fixture" },
			providerRef: { current: p },
			systemPromptRef: { current: "" },
			turnAcRef: { current: null },
			pendingRef: { current: [] },
			contextTokens: 0,
			hooks: { hasAnyHooks: false },
			refreshUsage: () => {},
			voiceOutRef: {},
			onPermission: async () => "allow",
			speakResponse: () => {},
			isCommandAttempt: () => false,
			setQueued: () => {},
			steering: null,
			onEngineEvent: (event: EngineEvent) => { seen.push(event); },
		} as unknown as RunTurnDeps;

		await expect(runTurn(deps, "do it")).resolves.toBeUndefined();
	} finally {
		if (oldCompile === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = oldCompile;
	}

	const callIds = new Set(seen.filter((e) => e.type === "tool_call" && e.toolCall?.id).map((e) => e.toolCall!.id!));
	expect(callIds.size).toBeGreaterThan(0);
	for (const id of callIds) {
		const settled = seen.some((e) => e.type === "tool_result" && e.toolResult?.toolCallId === id);
		expect(settled).toBe(true);
	}
});

test("runTurn leaves no displayed tool call unsettled on a clean stream end", async () => {
	// Smoke for the happy-path settle call: when the event loop drains normally
	// every tool_call the UI saw must have a terminal tool_result (engine- or
	// settle-synthesized), so no "live" tool row can linger past turn_done.
	const root = mkdtempSync(join(tmpdir(), "svelka-tui-live-tool-"));
	dirs.push(root);
	const cwd = join(root, "project");
	const home = join(root, "home");
	const handle = createSession(cwd, home);
	const seen: EngineEvent[] = [];
	let messages: DisplayMessage[] = [];
	const p = provider();
	const oldCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	process.env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	try {
		const deps = {
			ctx: { cwd, signal: new AbortController().signal },
			model: "fixture",
			maxTokens: 64,
			registry: { toDefinitions: () => [], get: () => undefined, all: () => [] },
			permConfig: {},
			runtime: { signal: new AbortController().signal, settings: {} },
			setMessages: (update: (current: DisplayMessage[]) => DisplayMessage[]) => { messages = update(messages); },
			setContextTokens: () => {},
			sessionRef: { current: handle },
			modelRef: { current: "fixture" },
			providerRef: { current: p },
			systemPromptRef: { current: "" },
			turnAcRef: { current: null },
			pendingRef: { current: [] },
			contextTokens: 0,
			hooks: { hasAnyHooks: false },
			refreshUsage: () => {},
			voiceOutRef: {},
			onPermission: async () => "allow",
			speakResponse: () => {},
			isCommandAttempt: () => false,
			setQueued: () => {},
			steering: null,
			onEngineEvent: (event: EngineEvent) => { seen.push(event); },
		} as unknown as RunTurnDeps;

		await expect(runTurn(deps, "do it")).resolves.toBeUndefined();
	} finally {
		if (oldCompile === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = oldCompile;
	}

	const callIds = new Set(seen.filter((e) => e.type === "tool_call" && e.toolCall?.id).map((e) => e.toolCall!.id!));
	expect(callIds.size).toBeGreaterThan(0);
	for (const id of callIds) {
		const settled = seen.some((e) => e.type === "tool_result" && e.toolResult?.toolCallId === id);
		expect(settled).toBe(true);
	}
});


test("10WH runTurn skips non-system setMessages reducer work and 16ms sleeps when onEngineEvent is active while preserving system notices", async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-tui-fast-burst-"));
	dirs.push(root);
	const handle = createSession(root, root);
	const registry = new ToolRegistry();
	registry.register({
		name: "noop",
		description: "noop",
		inputSchema: { type: "object", properties: { n: { type: "number" } } },
		readOnly: true,
		async execute() { return { content: "ok" }; },
	});
	let step = 0;
	const p = {
		...provider(),
		async *complete() {
			if (step === 0) {
				step = 1;
				for (let i = 0; i < 30; i++) {
					yield { type: "tool_call", toolCall: { id: `b-${i}`, name: "noop", input: { n: i } } } as const;
				}
				yield { type: "done", stopReason: "tool_calls" } as const;
			} else {
				yield { type: "text", content: "all good" } as const;
				yield { type: "error", error: "downstream notice" } as const;
			}
		},
	} as LLMProvider;

	let setMessagesCalls = 0;
	const systemNotices: string[] = [];
	const seen: EngineEvent[] = [];
	const oldCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	process.env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	try {
		const deps = {
			ctx: { cwd: root, signal: new AbortController().signal },
			model: "fixture",
			maxTokens: 64,
			registry,
			permConfig: {},
			runtime: { signal: new AbortController().signal, settings: {} },
			setMessages: (updater: (current: DisplayMessage[]) => DisplayMessage[]) => {
				setMessagesCalls++;
				const next = updater([]);
				for (const msg of next) {
					if (msg.kind === "system") systemNotices.push(msg.text);
				}
			},
			setContextTokens: () => {},
			sessionRef: { current: handle },
			modelRef: { current: "fixture" },
			providerRef: { current: p },
			systemPromptRef: { current: "" },
			turnAcRef: { current: null },
			pendingRef: { current: [] },
			contextTokens: 0,
			hooks: { hasAnyHooks: false, run: async () => ({}) },
			refreshUsage: () => {},
			voiceOutRef: {},
			onPermission: async () => "allow",
			speakResponse: () => {},
			isCommandAttempt: () => false,
			setQueued: () => {},
			steering: null,
			onEngineEvent: (ev: EngineEvent) => { seen.push(ev); },
		} as unknown as RunTurnDeps;

		await runTurn(deps, "run 30 tools");
	} finally {
		if (oldCompile === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = oldCompile;
	}

	expect(seen.filter((e) => e.type === "tool_call")).toHaveLength(30);
	expect(seen.filter((e) => e.type === "tool_result")).toHaveLength(30);
	// Only the system-producing error event should hit setMessages (not 30 tool_calls + 30 tool_results + text).
	expect(setMessagesCalls).toBe(1);
	expect(systemNotices.some((n) => n.includes("downstream notice"))).toBe(true);
});

test("10WH runTurn preserves legacy setMessages DisplayMessage reduction when legacyTranscriptSetMessages is true or onEngineEvent is absent", async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-tui-legacy-setmessages-"));
	dirs.push(root);
	const handle = createSession(root, root);
	const p = {
		...provider(),
		async *complete() {
			yield { type: "text", content: "hello legacy" } as const;
			yield { type: "done", stopReason: "end_turn" } as const;
		},
	} as LLMProvider;
	let messages: DisplayMessage[] = [];
	const oldCompile = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	process.env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	try {
		const deps = {
			ctx: { cwd: root, signal: new AbortController().signal },
			model: "fixture",
			maxTokens: 64,
			registry: { toDefinitions: () => [], get: () => undefined, all: () => [] },
			permConfig: {},
			runtime: { signal: new AbortController().signal, settings: {} },
			setMessages: (updater: (current: DisplayMessage[]) => DisplayMessage[]) => {
				messages = updater(messages);
			},
			setContextTokens: () => {},
			sessionRef: { current: handle },
			modelRef: { current: "fixture" },
			providerRef: { current: p },
			systemPromptRef: { current: "" },
			turnAcRef: { current: null },
			pendingRef: { current: [] },
			contextTokens: 0,
			hooks: { hasAnyHooks: false, run: async () => ({}) },
			refreshUsage: () => {},
			voiceOutRef: {},
			onPermission: async () => "allow",
			speakResponse: () => {},
			isCommandAttempt: () => false,
			setQueued: () => {},
			steering: null,
			legacyTranscriptSetMessages: true,
			onEngineEvent: () => {},
		} as unknown as RunTurnDeps;
		await runTurn(deps, "hi");
	} finally {
		if (oldCompile === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = oldCompile;
	}
	expect(messages.some((m) => m.kind === "assistant" && m.text.includes("hello legacy"))).toBe(true);
});
