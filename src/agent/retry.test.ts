import { describe, expect, it } from "bun:test";
import { computeDelay, retryDelayFromMessage, withRetry } from "./retry.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ProviderAttemptEvent } from "./lifecycle.ts";

const request: CompletionRequest = {
	model: "mock",
	systemPrompt: "",
	messages: [],
	tools: [],
	maxTokens: 10,
};

function provider(events: CompletionEvent[][]): LLMProvider {
	let calls = 0;
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			for (const event of events[calls++] ?? []) yield event;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["mock"]; },
	};
}

describe("provider retry lifecycle hooks", () => {
	it("reports attempt start, first event, success, and retry", async () => {
		const observed: ProviderAttemptEvent[] = [];
		const wrapped = withRetry(provider([
			[{ type: "error", error: "temporary", retryable: true }],
			[{ type: "text", content: "ok" }, { type: "done", stopReason: "stop" }],
		]), { maxRetries: 1, baseDelayMs: 0, onAttemptEvent: (event) => observed.push(event) });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.at(-1)?.type).toBe("done");
		expect(observed.map((event) => event.kind)).toEqual([
			"attempt_started",
			"retry",
			"attempt_started",
			"first_event",
			"attempt_succeeded",
		]);
		expect(observed[0]?.attemptId).not.toBe(observed[2]?.attemptId);
	});

	it("retries provider empty-response errors even when the adapter marks them non-retryable", async () => {
		const wrapped = withRetry(provider([
			[{ type: "error", error: "Provider returned an empty response", retryable: false }],
			[{ type: "text", content: "recovered" }, { type: "done", stopReason: "stop" }],
		]), { maxRetries: 1, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.find((event) => event.type === "text")?.content).toBe("recovered");
		expect(output.at(-1)?.type).toBe("done");
	});

	it("retries a status-less SSE JSON injection before visible output", async () => {
		const wrapped = withRetry(provider([
			[{ type: "error", error: "JSON error injected into SSE stream", retryable: false }],
			[{ type: "text", content: "recovered" }, { type: "done", stopReason: "stop" }],
		]), { maxRetries: 1, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.find((event) => event.type === "text")?.content).toBe("recovered");
		expect(output.at(-1)?.type).toBe("done");
	});

	it("retries an unknown status-less adapter error even when marked non-retryable", async () => {
		const wrapped = withRetry(provider([
			[{ type: "error", error: "opaque gateway parser failure", retryable: false }],
			[{ type: "text", content: "recovered" }, { type: "done", stopReason: "stop" }],
		]), { maxRetries: 1, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.find((event) => event.type === "text")?.content).toBe("recovered");
		expect(output.at(-1)?.type).toBe("done");
	});

	it("does not retry after partial stream and marks the attempt abandoned", async () => {
		const observed: ProviderAttemptEvent[] = [];
		const wrapped = withRetry(provider([
			[{ type: "text", content: "partial" }, { type: "error", error: "broken" }],
		]), { maxRetries: 2, baseDelayMs: 0, onAttemptEvent: (event) => observed.push(event) });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.map((event) => event.type)).toEqual(["text", "error"]);
		expect(observed.map((event) => event.kind)).toEqual([
			"attempt_started",
			"first_event",
			"attempt_abandoned",
		]);
	});

	it("reserves extra retries for 429 so a per-minute cooldown is actually waited out — but stays bounded", async () => {
		const observed: ProviderAttemptEvent[] = [];
		const events: CompletionEvent[][] = Array.from({ length: 6 }, () => [
			{ type: "error", error: "429 status code (no body)", status: 429, retryable: true },
		]);
		const wrapped = withRetry(provider(events), {
			maxRetries: 1, baseDelayMs: 0,
			onAttemptEvent: (event) => observed.push(event),
		});
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		// maxRetries 1 + RATE_LIMIT_EXTRA_RETRIES 3 = 4 attempts before giving up.
		expect(observed.filter((event) => event.kind === "retry")).toHaveLength(4);
		expect(output.at(-1)).toMatchObject({ type: "error", status: 429, retryable: false });
	});

	it("does not retry a permanent 429 (monthly usage cap / billing)", async () => {
		// Provider marks 429 retryable (status-based), but the payload's
		// billing/upgrade wording is a hard cap — the retry layer must not spend
		// its budget on a cooldown that can never clear.
		const wrapped = withRetry(provider([
			[{ type: "error", error: "you have reached your monthly usage limit, upgrade or add usage credits", status: 429, retryable: true }],
			[{ type: "error", error: "429 status code (no body)", status: 429, retryable: true }],
		]), { maxRetries: 3, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output).toHaveLength(1);
		expect(output[0]).toMatchObject({ type: "error", status: 429, retryable: false });
	});

	it("waits out Gemini's per-minute 429 even though its body mentions billing", async () => {
		// The real free-tier answer (2026-10-30): "billing details" wording, but a
		// stated 20 s cooldown. It used to fail at once as a permanent cap.
		const gemini = 'You exceeded your current quota, please check your plan and billing details. ... Generate content requests per minute limit exceeded on Free Tier.\nPlease retry in 0.01s.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"0s"}]';
		const waits: number[] = [];
		const wrapped = withRetry(provider([
			[{ type: "error", error: `429 [{"error":{"code":429,"message":"${gemini}}}]`, status: 429, retryable: true }],
			[{ type: "text", content: "pong" }, { type: "done", stopReason: "stop" }],
		]), { maxRetries: 1, baseDelayMs: 1 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) {
			if (event.type === "retry_wait") waits.push(event.retryAfterMs ?? -1);
			else output.push(event);
		}
		expect(output.find((event) => event.type === "text")?.content).toBe("pong");
		expect(waits[0]).toBeGreaterThan(0);
		expect(waits[0]).toBeLessThanOrEqual(10);
		expect(retryDelayFromMessage("Please retry in 20.559915529s.")).toBe(20_560);
		expect(retryDelayFromMessage('"retryDelay":"39s"')).toBe(39_000);
		expect(retryDelayFromMessage("429 status code (no body)")).toBeUndefined();
	});

	it("still fails fast on a 429 whose stated cooldown is hours, not a minute", async () => {
		const wrapped = withRetry(provider([
			[{ type: "error", error: "daily quota exhausted, billing account required. Please retry in 43200s.", status: 429, retryable: true }],
			[{ type: "text", content: "never" }],
		]), { maxRetries: 3, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output).toHaveLength(1);
		expect(output[0]).toMatchObject({ type: "error", status: 429, retryable: false });
	});

	it("does not retry a non-retryable 404", async () => {
		const wrapped = withRetry(provider([
			[{ type: "error", error: "404 status code (no body)", status: 404, retryable: false }],
		]), { maxRetries: 3, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output).toHaveLength(1);
		expect(output[0]).toMatchObject({ type: "error", status: 404, retryable: false });
	});

	it("retries a thrown Bun socket close before the first byte", async () => {
		let calls = 0;
		const flaky: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> {
				if (calls++ === 0) throw new Error("The socket connection was closed unexpectedly.");
				yield { type: "text", content: "ok" };
				yield { type: "done", stopReason: "stop" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const wrapped = withRetry(flaky, { maxRetries: 1, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.at(-1)?.type).toBe("done");
		expect(calls).toBe(2);
	});

	it("retries a clean streaming transport failure by machine code", async () => {
		let calls = 0;
		const flaky: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> {
				if (calls++ === 0) {
					const error = new Error("request failed") as Error & { code: string };
					error.code = "ECONNRESET";
					throw error;
				}
				yield { type: "text", content: "recovered" };
				yield { type: "done", stopReason: "stop" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const wrapped = withRetry(flaky, { maxRetries: 1, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.at(-1)?.type).toBe("done");
		expect(output.find((event) => event.type === "text")?.content).toBe("recovered");
		expect(calls).toBe(2);
	});

	it("retries completeSync transport failures by the same machine-code classifier", async () => {
		let calls = 0;
		const flaky: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> { yield { type: "done", stopReason: "stop" }; },
			async completeSync() {
				if (calls++ === 0) {
					const error = new Error("request failed") as Error & { code: string };
					error.code = "ECONNRESET";
					throw error;
				}
				return "recovered";
			},
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const wrapped = withRetry(flaky, { maxRetries: 1, baseDelayMs: 0 });
		expect(await wrapped.completeSync(request)).toBe("recovered");
		expect(calls).toBe(2);
	});

	it("retries completeSync after an SSE JSON injection", async () => {
		let calls = 0;
		const flaky: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> { yield { type: "done", stopReason: "stop" }; },
			async completeSync() {
				if (calls++ === 0) throw new Error("JSON error injected into SSE stream");
				return "recovered";
			},
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const wrapped = withRetry(flaky, { maxRetries: 1, baseDelayMs: 0 });
		expect(await wrapped.completeSync(request)).toBe("recovered");
		expect(calls).toBe(2);
	});

	it("retries a socket close that lands after thinking but before any visible output", async () => {
		// Regression: a reasoning model can emit thinking for minutes before its
		// first token. A transport reset during that window committed nothing the
		// user saw, so the turn must be retried instead of dying as "✗ Failed".
		let calls = 0;
		const flaky: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> {
				if (calls++ === 0) {
					yield { type: "thinking", content: "reasoning about the task for 193 seconds" };
					throw new Error("The socket connection was closed unexpectedly.");
				}
				yield { type: "text", content: "recovered" };
				yield { type: "done", stopReason: "stop" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const wrapped = withRetry(flaky, { maxRetries: 1, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.at(-1)?.type).toBe("done");
		expect(output.filter((event) => event.type === "text")).toHaveLength(1);
		expect(calls).toBe(2);
	});

	it("still refuses to retry once visible text has streamed", async () => {
		let calls = 0;
		const flaky: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> {
				calls++;
				yield { type: "text", content: "partial answer" };
				throw new Error("The socket connection was closed unexpectedly.");
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const wrapped = withRetry(flaky, { maxRetries: 2, baseDelayMs: 0 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(calls).toBe(1);
		expect(output.map((event) => event.type)).toEqual(["text", "error"]);
	});
});

it("preserves credentials errors for the host instead of retrying them", async () => {
  let calls = 0;
  const credentials = Object.assign(new Error("no API key for openrouter"), { isCredentialsError: true });
  const missing: LLMProvider = {
    type: "openrouter", model: "stealth/space-bunny-alpha",
    async *complete() { calls++; throw credentials; },
    async completeSync() { calls++; throw credentials; },
    async healthCheck() { return false; }, async listModels() { return []; },
  };
  const wrapped = withRetry(missing, { maxRetries: 3, baseDelayMs: 0 });
  await expect((async () => { for await (const _ of wrapped.complete(request)) { /* drain */ } })()).rejects.toBe(credentials);
  expect(calls).toBe(1);
});

describe("saturated model (503) waits out a real window", () => {
	// Measured on evren 2026-10-31: "Model şu anda dolu" arrives as HTTP 503 in
	// ~5.3s and the model stays saturated that whole time (5 of 6 requests).
	// A jittered [0, 500ms] backoff re-probes inside the saturation and burns the
	// budget in about a second, which the user experiences as "no answer, no warning".
	it("waits one saturation window instead of jittering into it", () => {
		expect(computeDelay(0, 500, 30_000, undefined, 1, 503)).toBe(5_000);
		expect(computeDelay(1, 500, 30_000, undefined, 1, 529)).toBe(5_000);
	});

	it("honours an explicit Retry-After above the window", () => {
		expect(computeDelay(0, 500, 30_000, 9_000, 1, 503)).toBe(9_000);
	});

	it("keeps the zero-delay fast path for tests and benchmarks", () => {
		expect(computeDelay(0, 0, 30_000, undefined, 1, 503)).toBe(0);
	});

	it("survives more than one saturation window before giving up", async () => {
		const busy: CompletionEvent[] = [
			{ type: "error", error: "Model şu anda dolu", retryable: true, status: 503 } as CompletionEvent,
		];
		// maxRetries 1 gave the pre-fix code two calls total; the widened capacity
		// budget must reach a third and land the answer.
		const wrapped = withRetry(provider([
			busy,
			busy,
			[{ type: "text", content: "cevap" }, { type: "done", stopReason: "stop" }],
		]), { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 });
		const output: CompletionEvent[] = [];
		for await (const event of wrapped.complete(request)) output.push(event);
		expect(output.find((event) => event.type === "text")?.content).toBe("cevap");
		expect(output.at(-1)?.type).toBe("done");
	});
});
