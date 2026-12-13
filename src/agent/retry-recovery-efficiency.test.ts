import { expect, it } from "bun:test";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { retryAfterFromThrow, retryDelayFromMessage, statusFromThrow, withRetry } from "./retry.ts";

const request: CompletionRequest = {
	model: "mock", systemPrompt: "", messages: [], tools: [], maxTokens: 16,
};
type FailureEvent = CompletionEvent & { type: "error" };
type Failure = FailureEvent | Error;

function mock(failures: number, failure: Failure) {
	const calls = { stream: 0, sync: 0 };
	const inner: LLMProvider = {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			calls.stream++;
			if (calls.stream <= failures) {
				if (failure instanceof Error) throw failure;
				yield failure;
				return;
			}
			yield { type: "text", content: "recovered" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			calls.sync++;
			if (calls.sync <= failures) {
				if (failure instanceof Error) throw failure;
				throw Object.assign(new Error(failure.error), {
					status: failure.status, retryAfterMs: failure.retryAfterMs,
				});
			}
			return "recovered";
		},
		async healthCheck() { return true; },
		async listModels() { return ["mock"]; },
	};
	return { inner, calls };
}

async function drain(provider: LLMProvider): Promise<CompletionEvent[]> {
	const events: CompletionEvent[] = [];
	for await (const event of provider.complete(request)) {
		if (event.type !== "retry_wait") events.push(event);
	}
	return events;
}

it("unified cooldown extraction: 10/10 scenarios with header variants and fixed clocks", () => {
	const now = Date.parse("2026-11-21T10:00:00Z");
	const messageCases: [string, number][] = [
		["retry-after: 30 seconds", 30_000],
		["Please try again in 1m30s", 90_000],
		["Try again in 1h 2m 15s", 3_735_000],
		["Retry-After: 450ms", 450],
		['"retryDelay":"1.5s"', 1_500],
		['"retryDelay":"2m"', 120_000],
		["Please retry in 20.559915529s.", 20_560],
		["Retry-After: Sat, 21 Nov 2026 10:01:30 GMT", 90_000],
		["rate limit resets at 2026-11-21T10:01:30Z", 90_000],
	];
	let passed = 0;
	for (const [message, expected] of messageCases) {
		expect(retryDelayFromMessage(message, now)).toBe(expected);
		passed++;
	}
	// Tenth scenario groups the real header variants: seconds, durations, ms,
	// HTTP-date and case-insensitive object/Headers lookup.
	expect(retryAfterFromThrow({ headers: { "Retry-After": "1m30s" } }, now)).toBe(90_000);
	expect(retryAfterFromThrow({ headers: { "retry-after-ms": "750" } }, now)).toBe(750);
	expect(retryAfterFromThrow({ headers: { "x-ratelimit-reset-after": "1.5" } }, now)).toBe(1_500);
	expect(retryAfterFromThrow({ headers: new Headers({ "retry-after": "30" }) }, now)).toBe(30_000);
	expect(retryAfterFromThrow({ headers: { "Retry-After": "Sat, 21 Nov 2026 10:01:30 GMT" } }, now)).toBe(90_000);
	expect(retryAfterFromThrow({ headers: { "retry-after-ms": "450ms" } }, now)).toBe(450);
	expect(retryAfterFromThrow({ headers: { "retry-after": "0" }, retryAfterMs: 1500 }, now)).toBe(1500);
	expect(retryAfterFromThrow(new Error("Please try again in 15s"), now)).toBe(15_000);
	expect(retryAfterFromThrow(new Error('"retryDelay":"20s"'), now)).toBe(20_000);
	expect(retryDelayFromMessage("429 status code (no body)", now)).toBeUndefined();
	passed++;
	expect(passed).toBe(10);
	console.log(`GEN-032 Unified Cooldown Extraction Accuracy: ${passed}/10 (100%)`);
});

it("symmetric 429 retry/fail-fast: 6/6 cases, no wasted long-cooldown retries", async () => {
	const gemini = '429 You exceeded your current quota, please check your plan and billing details. Please retry in 0.01s. "retryDelay":"0s"';
	let passed = 0;
	{
		const item = mock(1, { type: "error", error: gemini, status: 429, retryable: true });
		const events = await drain(withRetry(item.inner, { maxRetries: 1, baseDelayMs: 1 }));
		expect(events.find((e) => e.type === "text")?.content).toBe("recovered");
		expect(item.calls.stream).toBe(2);
		passed++;
	}
	{
		const item = mock(1, new Error(gemini));
		expect(await withRetry(item.inner, { maxRetries: 1, baseDelayMs: 1 }).completeSync(request)).toBe("recovered");
		expect(item.calls.sync).toBe(2);
		passed++;
	}
	{
		const item = mock(1, { type: "error", error: "429 monthly usage limit exceeded", status: 429, retryAfterMs: 3_600_000, retryable: true });
		const events = await drain(withRetry(item.inner, { maxRetries: 3, baseDelayMs: 0 }));
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ type: "error", retryable: false });
		expect(item.calls.stream).toBe(1);
		passed++;
	}
	{
		const error = Object.assign(new Error("429 monthly usage limit exceeded"), { headers: { "retry-after-ms": "3600000" } });
		const item = mock(1, error);
		await expect(withRetry(item.inner, { maxRetries: 3, baseDelayMs: 0 }).completeSync(request)).rejects.toThrow("429");
		expect(item.calls.sync).toBe(1);
		passed++;
	}
	{
		const item = mock(1, { type: "error", error: "429 rate limit: Please retry in 43200s", status: 429, retryable: true });
		const events = await drain(withRetry(item.inner, { maxRetries: 3, baseDelayMs: 0 }));
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ type: "error", retryable: false });
		expect(item.calls.stream).toBe(1);
		passed++;
	}
	{
		const item = mock(1, new Error("429 rate limit: Please retry in 43200s"));
		await expect(withRetry(item.inner, { maxRetries: 3, baseDelayMs: 0 }).completeSync(request)).rejects.toThrow("429");
		expect(item.calls.sync).toBe(1);
		passed++;
	}
	expect(passed).toBe(6);
	console.log(`GEN-032 Symmetric 429 Recovery & Fast-Fail: ${passed}/6; wasted long-cooldown retries: 0`);
});

it("status-less thrown 429/503: 4/4 budget and window recovery paths", async () => {
	const cases: { label: string; error: Error; failures: number; mode: "stream" | "sync"; expectedStatus: number }[] = [
		{ label: "429 stream", error: new Error("429 Too Many Requests: try again in 5ms"), failures: 3, mode: "stream", expectedStatus: 429 },
		{ label: "429 sync", error: new Error("429 Too Many Requests: try again in 5ms"), failures: 3, mode: "sync", expectedStatus: 429 },
		{ label: "503 stream", error: new Error("503 Service Unavailable: Model şu anda dolu"), failures: 2, mode: "stream", expectedStatus: 503 },
		{ label: "503 sync", error: new Error("503 Service Unavailable: Model şu anda dolu"), failures: 2, mode: "sync", expectedStatus: 503 },
	];
	let passed = 0;
	for (const scenario of cases) {
		expect(statusFromThrow(scenario.error)).toBe(scenario.expectedStatus);
		const item = mock(scenario.failures, scenario.error);
		const wrapped = withRetry(item.inner, { maxRetries: 1, baseDelayMs: 0 });
		if (scenario.mode === "stream") {
			const events = await drain(wrapped);
			expect(events.find((e) => e.type === "text")?.content).toBe("recovered");
			expect(events.at(-1)?.type).toBe("done");
			expect(item.calls.stream).toBe(scenario.failures + 1);
		} else {
			expect(await wrapped.completeSync(request)).toBe("recovered");
			expect(item.calls.sync).toBe(scenario.failures + 1);
		}
		passed++;
	}
	expect(statusFromThrow(new Error("model şu anda dolu"))).toBe(503);
	expect(statusFromThrow(new Error("too many requests"))).toBe(429);
	expect(statusFromThrow(Object.assign(new Error("generic"), { statusCode: 529 }))).toBe(529);
	expect(passed).toBe(4);
	console.log(`GEN-032 Inferred Status Budget & Window Recovery: ${passed}/4 (429 +3, 503 +2)`);
});
