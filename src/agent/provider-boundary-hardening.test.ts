import { describe, expect, it } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";
import {
	readProviderAttemptLimits,
	runProviderAttempt,
	type ProviderAttemptResult,
} from "./provider-attempt.ts";
import { withRetry } from "./retry.ts";

function baseProvider(complete: LLMProvider["complete"]): LLMProvider {
	return {
		type: "openai",
		model: "fixture",
		complete,
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
}

async function collectAttempt(provider: LLMProvider, signal = new AbortController().signal) {
	const stream = runProviderAttempt({
		provider,
		request: {
			model: "fixture",
			messages: [{ type: "user", content: "test" }],
			systemPrompt: "",
			tools: [],
			maxTokens: 64,
			signal,
		},
		limits: readProviderAttemptLimits(),
		usage: { input: 0, output: 0 },
		contextTokens: 0,
		deadline: null,
		attempt: { attemptId: "fixture", attemptNumber: 0, provider: "openai" },
		emitLifecycle: () => ({ type: "turn_done" }),
	});
	const events: Array<{ type: string; error?: string }> = [];
	for (;;) {
		const next = await stream.next();
		if (next.done) return { result: next.value as ProviderAttemptResult, events };
		events.push(next.value);
	}
}

describe("provider attempt terminal boundaries", () => {
	it("ignores every provider frame after a terminal done", async () => {
		const provider = baseProvider(async function* (): AsyncGenerator<CompletionEvent> {
			yield { type: "text", content: "finished" };
			yield { type: "done", stopReason: "stop" };
			yield { type: "tool_call", toolCall: { id: "late", name: "Write", input: { path: "late" } } };
			yield { type: "error", error: "late error" };
		});

		const { result, events } = await collectAttempt(provider);
		expect(result.kind).toBe("response");
		if (result.kind === "response") {
			expect(result.text).toBe("finished");
			expect(result.stopReason).toBe("stop");
			expect(result.toolCalls).toEqual([]);
		}
		expect(events.some((event) => event.type === "error")).toBe(false);
	});

	it("classifies caller abort during retry backoff as cancellation, not the stale provider failure", async () => {
		const controller = new AbortController();
		const inner = baseProvider(async function* (): AsyncGenerator<CompletionEvent> {
			yield {
				type: "error",
				error: "rate limited before first byte",
				status: 429,
				retryable: true,
				retryAfterMs: 5_000,
			};
		});
		const provider = withRetry(inner, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5_000 });
		const stream = runProviderAttempt({
			provider,
			request: {
				model: "fixture",
				messages: [{ type: "user", content: "test" }],
				systemPrompt: "",
				tools: [],
				maxTokens: 64,
				signal: controller.signal,
			},
			limits: readProviderAttemptLimits(),
			usage: { input: 0, output: 0 },
			contextTokens: 0,
			deadline: null,
			attempt: { attemptId: "retry-abort", attemptNumber: 0, provider: "openai" },
			emitLifecycle: () => ({ type: "turn_done" }),
		});

		const events: Array<{ type: string; error?: string }> = [];
		let result: ProviderAttemptResult | undefined;
		for (;;) {
			const next = await stream.next();
			if (next.done) {
				result = next.value;
				break;
			}
			events.push(next.value);
			if (next.value.type === "activity") controller.abort();
		}

		expect(result).toEqual({ kind: "failure" });
		const errors = events.filter((event) => event.type === "error");
		expect(errors).toHaveLength(1);
		expect(errors[0]?.error).toBe("Request was aborted.");
		expect(errors[0]?.error).not.toContain("rate limited");
	});
});
