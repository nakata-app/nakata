import { expect, test } from "bun:test";
import { runQuery, readGitDiffStat } from "./query.ts";
import { readGitDiffStat as canonicalReadGitDiffStat } from "./git-diff-stat.ts";
import { SECRET_MARK } from "./secret-guard.ts";
import type { LLMProvider } from "../provider/provider.ts";

test("query retains the legacy git accounting export", () => {
	expect(readGitDiffStat).toBe(canonicalReadGitDiffStat);
});

test("real query facade redacts streamed secrets after extraction", async () => {
	const secret = `sk-proj-${"A".repeat(32)}`; // Synthetic test data only.
	const provider: LLMProvider = {
		type: "deepseek", model: "deepseek-v4-pro",
		async *complete() {
			yield { type: "text", content: `Result: ${secret}\n` };
			yield { type: "done", stopReason: "end_turn" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["deepseek-v4-pro"]; },
	};
	const text: string[] = [];
	const errors: string[] = [];
	for await (const event of runQuery({
		provider, model: provider.model, systemPrompt: "", maxTokens: 256,
		tools: [], executeTool: async () => ({ content: "unused" }),
		messages: [{ type: "user", content: "Return the result." }],
		maxTurns: 2, corrections: { enabled: false }, evolution: { enabled: false },
	})) {
		if (event.type === "text" && event.content) text.push(event.content);
		if (event.type === "error") errors.push(event.error ?? "unknown");
	}
	expect(errors).toEqual([]);
	expect(text.join("")).toContain(SECRET_MARK);
	expect(text.join("")).not.toContain(secret);
});

test("runQuery lets a blocking Stop hook continue the same task before terminal completion", async () => {
	let providerCalls = 0;
	let stopCalls = 0;
	const provider: LLMProvider = {
		type: "openai", model: "gpt-5.6-sol",
		async *complete() {
			providerCalls++;
			yield { type: "text", content: providerCalls === 1 ? "Initial result." : "Verified result." };
			yield { type: "done", stopReason: "end_turn", endTurn: true };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["gpt-5.6-sol"]; },
	};
	const hooks = {
		async run(event: string) {
			if (event !== "Stop") return { blocked: false, approved: false, stop: false, messages: [] };
			stopCalls++;
			return stopCalls === 1
				? { blocked: true, approved: false, stop: false, reason: "Verify before stopping.", messages: [] }
				: { blocked: false, approved: false, stop: false, messages: [] };
		},
	};
	const events = [];
	for await (const event of runQuery({
		provider, model: provider.model, systemPrompt: "", maxTokens: 256,
		tools: [], executeTool: async () => ({ content: "unused" }),
		messages: [{ type: "user", content: "Finish and verify." }],
		maxTurns: 4, corrections: { enabled: false }, evolution: { enabled: false },
		hooks: hooks as never,
	})) events.push(event);
	expect(providerCalls).toBe(2);
	expect(stopCalls).toBe(2);
	expect(events.filter((event) => event.type === "done")).toHaveLength(1);
	expect(events.some((event) => event.type === "error")).toBe(false);
});
