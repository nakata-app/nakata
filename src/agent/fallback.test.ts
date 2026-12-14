import { describe, expect, it } from "bun:test";
import { withFallback } from "./fallback.ts";
import { withRetry } from "./retry.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ProviderAttemptEvent } from "./lifecycle.ts";

const request: CompletionRequest = {
	model: "primary-model",
	systemPrompt: "",
	messages: [],
	tools: [],
	maxTokens: 1,
};

function provider(
	type: LLMProvider["type"],
	model: string,
	events: CompletionEvent[],
	receivedModels?: string[],
): LLMProvider {
	return {
		type,
		model,
		async *complete(attempt) {
			receivedModels?.push(attempt.model);
			for (const event of events) yield event;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return [model]; },
	};
}

describe("provider fallback", () => {
	it("sync sağlayıcı iptali yutup geç yanıt döndürürse başarı saymaz", async () => {
		const ac = new AbortController();
		let calls = 0;
		const p = provider("openai", "primary-model", []);
		p.completeSync = async () => { calls++; ac.abort(); return "geç yanıt"; };
		await expect(withFallback([p, p]).completeSync({ ...request, signal: ac.signal })).rejects.toThrow();
		expect(calls).toBe(1);
	});

	it("sync iptal edilmiş istekte hiçbir sağlayıcıyı çağırmaz", async () => {
		const ac = new AbortController();
		ac.abort();
		let calls = 0;
		const p = provider("openai", "primary-model", []);
		p.completeSync = async () => { calls++; return "yanıt"; };
		await expect(withFallback([p, p]).completeSync({ ...request, signal: ac.signal })).rejects.toThrow();
		expect(calls).toBe(0);
	});

	it("sync ilk sağlayıcıda iptal olursa fallback başlatmaz", async () => {
		const ac = new AbortController();
		let fallbackCalls = 0;
		const first = provider("openai", "primary-model", []);
		first.completeSync = async () => { ac.abort(); throw new Error("iptal"); };
		const second = provider("ollama", "other", []);
		second.completeSync = async () => { fallbackCalls++; return "yanıt"; };
		await expect(withFallback([first, second]).completeSync({ ...request, signal: ac.signal })).rejects.toThrow();
		expect(fallbackCalls).toBe(0);
	});
	it("falls back after a clean 429 and pins the fallback model", async () => {
		const attempts: ProviderAttemptEvent[] = [];
		const fallbackModels: string[] = [];
		const fallback = withFallback([
			provider("deepseek", "primary-model", [
				{ type: "error", error: "429 status code (no body)", status: 429, retryable: true },
			]),
			provider("ollama", "fallback-model", [
				{ type: "text", content: "recovered" },
				{ type: "done", stopReason: "stop" },
			], fallbackModels),
		], { onAttemptEvent: (event) => attempts.push(event) });

		const output: CompletionEvent[] = [];
		for await (const event of fallback.complete(request)) output.push(event);

		expect(output.map((event) => event.type)).toEqual(["text", "done"]);
		expect(fallbackModels).toEqual(["fallback-model"]);
		expect(attempts.map((event) => event.kind)).toEqual([
			"attempt_started",
			"fallback",
			"attempt_started",
			"attempt_succeeded",
		]);
	});

	it("surfaces the root cause, not just the last credential's error, when the whole chain fails", async () => {
		const fallback = withFallback([
			provider("ollama", "glm-5.3-flash", [
				{ type: "error", error: "429 you (user) have reached your weekly usage limit", status: 429, retryable: true },
			]),
			provider("ollama", "glm-5.3-flash", [
				{ type: "error", error: "401 Unauthorized", status: 401, retryable: false },
			]),
		]);

		const output: CompletionEvent[] = [];
		for await (const event of fallback.complete(request)) output.push(event);

		const errorEvent = output.at(-1);
		expect(errorEvent?.type).toBe("error");
		const message = errorEvent?.type === "error" ? (errorEvent.error ?? "") : "";
		expect(message).toContain("429 you (user) have reached your weekly usage limit");
		expect(message).toContain("401 Unauthorized");
		expect(message.startsWith("429")).toBe(true);
	});

	it("sync path keeps the first failure in the thrown message", async () => {
		const first = provider("ollama", "glm-5.3-flash", []);
		first.completeSync = async () => { throw new Error("quota exhausted"); };
		const second = provider("ollama", "glm-5.3-flash", []);
		second.completeSync = async () => { throw new Error("invalid api key"); };

		await expect(withFallback([first, second]).completeSync(request)).rejects.toThrow(
			/quota exhausted \(fallback chain: quota exhausted; invalid api key\)/,
		);
	});

	it("does not replay the whole fallback chain after the last provider returns an SSE JSON error", async () => {
		let primaryCalls = 0;
		let fallbackCalls = 0;
		const primary: LLMProvider = {
			type: "deepseek",
			model: "primary-model",
			async *complete() {
				primaryCalls++;
				yield { type: "error", error: "429 status code (no body)", status: 429, retryable: true } as CompletionEvent;
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["primary-model"]; },
		};
		const secondary: LLMProvider = {
			type: "openai",
			model: "stealth/space-bunny-alpha",
			async *complete() {
				fallbackCalls++;
				yield { type: "error", error: "JSON error injected into SSE stream", retryable: false } as CompletionEvent;
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["stealth/space-bunny-alpha"]; },
		};
		const wrapped = withRetry(withFallback([primary, secondary]), {
			maxRetries: 3,
			baseDelayMs: 0,
		});

		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);

		expect(primaryCalls).toBe(1);
		expect(fallbackCalls).toBe(1);
		expect(output).toHaveLength(1);
		const errorMessage = output[0]?.type === "error" ? String(output[0].error) : "";
		// The primary's 429 stays visible ahead of the fallback's message.
		expect(errorMessage).toMatch(/^429 status code \(no body\)/);
		expect(errorMessage).toContain("JSON error injected into SSE stream");
		expect(output[0]).toMatchObject({
			type: "error",
			retryable: false,
			retryExhausted: true,
		});
	});

	it("stamps a fallback tool call with the model that actually produced it", async () => {
		const fallback = withFallback([
			provider("deepseek", "primary-model", [
				{ type: "error", error: "429", retryable: true },
			]),
			provider("ollama", "fallback-model", [
				{
					type: "tool_call",
					toolCall: { id: "call-1", name: "Read", input: { path: "x" } },
				},
				{ type: "done", stopReason: "tool_use" },
			]),
		]);

		const output: CompletionEvent[] = [];
		for await (const event of fallback.complete(request)) output.push(event);

		const call = output.find((event) => event.type === "tool_call")?.toolCall;
		expect(call?.runtimeModel).toBe("fallback-model");
		expect(call?.runtimeProvider).toBe("ollama");
	});

	it("falls back when the primary dies mid-thinking, before any visible output", async () => {
		// Regression: thinking-only output must not count as a commitment, or a
		// reasoning model that loses its socket mid-reasoning leaves the user with
		// "✗ Failed · 193.9s" instead of the healthy fallback model answering.
		const fallback = withFallback([
			{
				type: "openai" as never,
				model: "primary-model",
				async *complete(): AsyncGenerator<CompletionEvent> {
					yield { type: "thinking", content: "reasoning for 193 seconds" };
					throw new Error("The socket connection was closed unexpectedly.");
				},
				async completeSync() { return ""; },
				async healthCheck() { return true; },
				async listModels() { return ["primary-model"]; },
			},
			provider("ollama", "fallback-model", [
				{ type: "text", content: "recovered" },
				{ type: "done", stopReason: "stop" },
			]),
		]);

		const output: CompletionEvent[] = [];
		for await (const event of fallback.complete(request)) output.push(event);

		expect(output.map((event) => event.type)).toEqual(["thinking", "text", "done"]);
		expect(output.at(-1)?.type).toBe("done");
	});
});

describe("fallback maliyet atfı", () => {
	it("yedek devreye girdiğinde yanıtı veren modeli bildirir", async () => {
		const fallback = withFallback([
			provider("ollama", "primary-model", [
				{ type: "error", error: "403 payment past due", retryable: true },
			]),
			provider("deepseek", "fallback-model", [
				{ type: "text", content: "OK" },
				{ type: "done", stopReason: "stop", usage: { input: 5, output: 2 } },
			]),
		]);

		const output: CompletionEvent[] = [];
		for await (const event of fallback.complete(request)) output.push(event);

		// model/type her zaman zincirin PRIMARY'sidir; faturalama servingModel okumalı.
		expect(fallback.model).toBe("primary-model");
		expect(fallback.servingModel).toBe("fallback-model");
		expect(fallback.servingProvider).toBe("deepseek");
		expect(output.at(-1)?.type).toBe("done");
	});

	it("birincil başarılıysa servingModel birincil modeldir", async () => {
		const fallback = withFallback([
			provider("deepseek", "primary-model", [
				{ type: "text", content: "OK" },
				{ type: "done", stopReason: "stop" },
			]),
			provider("deepseek", "fallback-model", [
				{ type: "text", content: "yedek" },
				{ type: "done", stopReason: "stop" },
			]),
		]);

		for await (const _event of fallback.complete(request)) { /* tüket */ }

		expect(fallback.servingModel).toBe("primary-model");
	});
});
