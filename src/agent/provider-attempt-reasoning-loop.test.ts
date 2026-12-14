import { expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";
import {
	readProviderAttemptLimits,
	runProviderAttempt,
	type ProviderAttemptResult,
} from "./provider-attempt.ts";

function provider(events: CompletionEvent[]): LLMProvider {
	return {
		type: "openai",
		model: "fixture",
		async *complete() {
			for (const event of events) yield event;
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["fixture"];
		},
	};
}

async function collect(events: CompletionEvent[]) {
	const stream = runProviderAttempt({
		provider: provider(events),
		request: {
			model: "fixture",
			messages: [{ type: "user", content: "test" }],
			systemPrompt: "",
			tools: [],
			maxTokens: 8192,
			signal: new AbortController().signal,
		},
		limits: {
			...readProviderAttemptLimits(),
			THINKING_TIMEOUT_MS: 60_000,
			PROVIDER_CALL_TIMEOUT_MS: 60_000,
			MAX_THINKING_TOKENS: 65_536,
		},
		usage: { input: 0, output: 0 },
		contextTokens: 0,
		deadline: null,
		attempt: { attemptId: "reasoning-loop", attemptNumber: 0, provider: "openai" },
		emitLifecycle: () => ({ type: "turn_done" }),
	});
	const emitted: Array<{ type: string; content?: string; error?: string }> = [];
	let result: ProviderAttemptResult | undefined;
	for (;;) {
		const next = await stream.next();
		if (next.done) {
			result = next.value;
			break;
		}
		emitted.push(next.value);
	}
	return { result, emitted };
}

test("aborts a repeated reasoning loop while the provider is still streaming", async () => {
	const repeated =
		"I keep reconsidering the exact same voice-routing decision without adding any new evidence or taking an action, so this sentence intentionally represents a stuck reasoning loop. " +
		"x".repeat(430) +
		".";
	const { result, emitted } = await collect([
		{ type: "thinking", content: repeated },
		{ type: "thinking", content: repeated },
		{ type: "thinking", content: repeated },
		{ type: "thinking", content: repeated },
		{ type: "text", content: "late answer must never escape" },
		{ type: "done", stopReason: "stop" },
	]);

	expect(result).toEqual({ kind: "failure" });
	const errors = emitted.filter(event => event.type === "error");
	expect(errors).toHaveLength(1);
	expect(errors[0]?.error).toContain("reasoning loop detected during streaming");
	expect(emitted.some(event => event.type === "text")).toBe(false);
	expect(emitted.filter(event => event.type === "thinking").length).toBeLessThan(4);
});

test("does not abort long but non-repeating reasoning", async () => {
	const distinct = Array.from({ length: 4 }, (_, index) =>
		`Reasoning section ${index}: this is deliberately long and distinct, with a different conclusion for step ${index}. ${String(index).repeat(500)}.`,
	);
	const { result, emitted } = await collect([
		...distinct.map(content => ({ type: "thinking" as const, content })),
		{ type: "text", content: "finished" },
		{ type: "done", stopReason: "stop" },
	]);

	expect(result?.kind).toBe("response");
	expect(emitted.some(event => event.type === "error")).toBe(false);
	expect(emitted.some(event => event.type === "text" && event.content === "finished")).toBe(true);
});
