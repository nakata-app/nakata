import { expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";
import { runQuery } from "./query.ts";

// ~800k tokens of history: more than the 150k pre-run budget can hold even after
// fitContextBudget's last-resort truncation, so it throws and runQuery's
// pre-run compaction must surface that as a single error event.
const block = "lorem ipsum dolor sit amet ".repeat(400);
const oversized: ConversationMessage[] = Array.from({ length: 300 }, () => ({ type: "user", content: block }));

function provider(summaryFails: boolean) {
	let completeCalls = 0;
	let summaryCalls = 0;
	const p: LLMProvider = {
		type: "custom", model: "test",
		async *complete() { completeCalls++; yield { type: "text", content: "Done." }; yield { type: "done", stopReason: "stop" }; },
		async completeSync() { summaryCalls++; if (summaryFails) throw new Error("summary down"); return "<summary>ok</summary>"; },
		async healthCheck() { return true; }, async listModels() { return ["test"]; },
	};
	return { p, completeCalls: () => completeCalls, summaryCalls: () => summaryCalls };
}

async function run(p: LLMProvider, knownContextTokens?: number) {
	const events: Array<{ type: string; error?: string; messages?: unknown }> = [];
	for await (const event of runQuery({ provider: p, model: "test", systemPrompt: "test", messages: oversized,
		tools: [], executeTool: async () => ({ content: "unused" }), maxTokens: 100, maxTurns: 1,
		evolution: { enabled: false }, corrections: { enabled: false },
		compact: { enabled: true, thresholdTokens: 1, keepRecent: 2, knownContextTokens },
	})) events.push(event as (typeof events)[number]);
	return events;
}

test("history over the pre-run budget yields one error and never calls the model", async () => {
	const f = provider(false);
	const events = await run(f.p);
	expect(events).toHaveLength(1);
	expect(events[0]!.type).toBe("error");
	expect(events[0]!.error).toContain("context budget exceeded");
	expect(events[0]!.messages).toBe(oversized);
	expect(f.summaryCalls()).toBe(0);
	expect(f.completeCalls()).toBe(0);
});

test("budget overflow after a failed summary yields one error and never calls the model", async () => {
	const f = provider(true);
	// A small known size skips the first fit, so the failure comes from the
	// fit that runs after the summary provider errors.
	const events = await run(f.p, 100);
	expect(f.summaryCalls()).toBeGreaterThan(0);
	expect(events).toHaveLength(1);
	expect(events[0]!.type).toBe("error");
	expect(events[0]!.error).toContain("context budget exceeded");
	expect(events[0]!.messages).toBe(oversized);
	expect(f.completeCalls()).toBe(0);
});
