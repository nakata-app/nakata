import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCustomProvidersCacheForTest } from "../provider/custom-providers.ts";
import { rememberContextWindow } from "./context-window.ts";
import { runQuery } from "./query.ts";
import { compact, estimateTokens, sanitizeToolPairs } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import type { EngineEvent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionRequest, ConversationMessage } from "../types/core.ts";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "query-context-"));
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

// The dynamic tail (memory, procedural memory, learned guidance) rides on the
// latest user message, so assertions compare the delivered text without it.
const DYNAMIC_TAIL_MARKER = "\n\n[dynamic task context]\n";
const deliveredText = (message: ConversationMessage): string =>
	message.content.split(DYNAMIC_TAIL_MARKER)[0] ?? "";

function fakeProvider(summaryFails = false) {
	const requests: CompletionRequest[] = [];
	const summaries: CompletionRequest[] = [];
	const provider: LLMProvider = {
		type: "deepseek", model: "fake",
		async *complete(request) {
			requests.push({ ...request, messages: structuredClone(request.messages) });
			yield { type: "text", content: "Finished." };
			yield { type: "done", stopReason: "end_turn" };
		},
		async completeSync(request) {
			summaries.push({ ...request, messages: structuredClone(request.messages) });
			if (summaryFails) throw new Error("summary offline");
			return "A deliberately general summary.";
		},
		async healthCheck() { return true; },
		async listModels() { return ["fake"]; },
	};
	return { provider, requests, summaries };
}

function history(oldChars: number): ConversationMessage[] {
	return [
		{ type: "system", content: "SYSTEM_RULE" },
		{ type: "user", content: "ORIGINAL_TASK" },
		{ type: "assistant", content: "x".repeat(oldChars), toolCalls: [{ id: "old", name: "Read", input: {} }] },
		{ type: "tool_result", toolCallId: "old", toolName: "Read", content: "old evidence" },
		{ type: "assistant", content: "new step", toolCalls: [{ id: "new", name: "Read", input: {} }] },
		{ type: "tool_result", toolCallId: "new", toolName: "Read", content: "new evidence" },
		{ type: "user", content: "CURRENT_TASK" },
	];
}

async function query(messages: ConversationMessage[], fixture: ReturnType<typeof fakeProvider>, thresholdTokens: number) {
	const events: EngineEvent[] = [];
	for await (const event of runQuery({
		provider: fixture.provider, model: "fake", systemPrompt: "test", messages,
		evolution: { home, cwd: home },
		maxTokens: 100, maxTurns: 1, tools: [], executeTool: async () => ({ content: "unused" }),
		compact: { enabled: true, thresholdTokens, keepRecent: 2 },
	})) events.push(event);
	return events;
}

test("preflight budget drops whole old groups while retaining task, rules, and latest evidence", async () => {
	const messages = history(400_000);
	const before = structuredClone(messages);
	const fixture = fakeProvider();
	await query(messages, fixture, 1e9);
	expect(fixture.requests).toHaveLength(1);
	const sent = fixture.requests[0]!.messages;
	expect(sent).toEqual(sanitizeToolPairs(sent));
	for (const content of ["ORIGINAL_TASK", "CURRENT_TASK", "SYSTEM_RULE", "new evidence"]) {
		expect(sent.some(m => deliveredText(m) === content)).toBe(true);
	}
	expect(sent.some(m => m.type === "tool_result" && m.toolCallId === "old")).toBe(false);
	expect(estimateTokens(sent)).toBeLessThan(150_000);
	expect(messages).toEqual(before);
});

test("summary failure keeps already fitting history and intact tool pairs", async () => {
	const messages = history(100);
	const before = structuredClone(messages);
	const fixture = fakeProvider(true);
	await query(messages, fixture, 1);
	expect(fixture.summaries).toHaveLength(1);
	expect(fixture.requests).toHaveLength(1);
	const sent = fixture.requests[0]!.messages;
	expect(sent).toEqual(sanitizeToolPairs(sent));
	for (const message of before) expect(sent.map(m => ({ ...m, content: deliveredText(m) }))).toContainEqual(message);
	expect(sent.some(m => m.type === "system" && m.content.includes("summary offline"))).toBe(true);
	expect(messages).toEqual(before);
});

for (const huge of ["user", "arguments"] as const) {
	test(`oversized latest ${huge} is truncated to fit without dropping intent or erroring`, async () => {
		const messages = history(100);
		if (huge === "user") messages[messages.length - 1]!.content = "CURRENT_TASK" + "u".repeat(400_000);
		else (messages[4] as Extract<ConversationMessage, { type: "assistant" }>).toolCalls![0]!.input = { data: "a".repeat(400_000) };
		const before = structuredClone(messages);
		const fixture = fakeProvider();
		const events = await query(messages, fixture, 1e9);
		expect(fixture.summaries).toHaveLength(0);
		expect(fixture.requests).toHaveLength(1);
		const sent = fixture.requests[0]!.messages;
		expect(sent).toEqual(sanitizeToolPairs(sent));
		expect(estimateTokens(sent)).toBeLessThan(150_000);
		expect(events.find(event => event.type === "error")).toBeUndefined();
		expect(messages).toEqual(before);
	});
}

for (const anchored of [false, true]) {
	test(`${anchored ? "anchored" : "ordinary"} summary preserves the original task after leading system messages`, async () => {
		const messages = history(100);
		const fixture = fakeProvider();
		const options = { keepRecent: 2, preserveFirstUserMessage: true };
		const result = anchored
			? (await compactAnchored(messages, fixture.provider, "fake", options)).messages
			: await compact(messages, fixture.provider, "fake", options);
		expect(result.some(m => m.type === "user" && m.content === "ORIGINAL_TASK")).toBe(true);
		expect(result.some(m => m.type === "user" && m.content === "CURRENT_TASK")).toBe(true);
		expect(fixture.summaries[0]!.messages.some(m => m.content === "ORIGINAL_TASK")).toBe(false);
		expect(result).toEqual(sanitizeToolPairs(result));
	});
}

test("runQuery preserves custom-provider compactThreshold and contextWindow when learnedContextWindow is large, and clamps when smaller", async () => {
	const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
	const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
	const prevKey = process.env.TEST_PREFLIGHT_OR_KEY;
	const largeModel = "orcache-preflight-large/deepseek-v4.1";
	const smallModel = "orcache-preflight-small/deepseek-v4.1";
	try {
		writeFileSync(
			join(home, "custom-providers.json"),
			JSON.stringify({
				providers: {
					"orcache-preflight-large": {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_PREFLIGHT_OR_KEY",
						stripPrefix: true,
						contextWindow: 360_000,
						compactThreshold: 280_000,
						models: ["deepseek-v4.1"],
					},
					"orcache-preflight-small": {
						baseUrl: "https://openrouter.ai/api/v1",
						apiKeyEnv: "TEST_PREFLIGHT_OR_KEY",
						stripPrefix: true,
						contextWindow: 360_000,
						compactThreshold: 280_000,
						models: ["deepseek-v4.1"],
					},
				},
			}),
		);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_PREFLIGHT_OR_KEY = "sk-test-preflight";
		resetCustomProvidersCacheForTest();

		// Large learned window (1M): ~160k-token history must NOT trigger 110k default compaction or 150k eviction
		rememberContextWindow(largeModel, 1_000_000);
		const largeFixture = fakeProvider();
		for await (const _ of runQuery({
			provider: largeFixture.provider,
			model: largeModel,
			systemPrompt: "test",
			messages: history(360_000),
			evolution: { home, cwd: home },
			maxTokens: 100,
			maxTurns: 1,
			tools: [],
			executeTool: async () => ({ content: "unused" }),
			compact: { enabled: true, keepRecent: 2 },
		})) {
			/* consume stream */
		}
		expect(largeFixture.summaries).toHaveLength(0);
		expect(largeFixture.requests).toHaveLength(1);
		expect(
			largeFixture.requests[0]!.messages.some(
				(m) => m.type === "tool_result" && m.toolCallId === "old",
			),
		).toBe(true);

		// Smaller learned window (64k): must still clamp both MAX_CTX and threshold safely
		rememberContextWindow(smallModel, 64_000);
		const smallFixture = fakeProvider();
		for await (const _ of runQuery({
			provider: smallFixture.provider,
			model: smallModel,
			systemPrompt: "test",
			messages: history(220_000),
			evolution: { home, cwd: home },
			maxTokens: 100,
			maxTurns: 1,
			tools: [],
			executeTool: async () => ({ content: "unused" }),
			compact: { enabled: true, keepRecent: 2 },
		})) {
			/* consume stream */
		}
		expect(smallFixture.requests).toHaveLength(1);
		expect(estimateTokens(smallFixture.requests[0]!.messages)).toBeLessThan(64_000);
		expect(
			smallFixture.requests[0]!.messages.some(
				(m) => m.type === "tool_result" && m.toolCallId === "old",
			),
		).toBe(false);
	} finally {
		resetCustomProvidersCacheForTest();
		if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
		if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
		if (prevKey === undefined) delete process.env.TEST_PREFLIGHT_OR_KEY;
		else process.env.TEST_PREFLIGHT_OR_KEY = prevKey;
	}
});
