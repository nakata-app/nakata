import { expect, test } from "bun:test";
import { runProviderAttempt, readProviderAttemptLimits } from "./provider-attempt.ts";
import type { LLMProvider } from "../provider/provider.ts";

for (const reason of ["caller", "deadline", "call", "call-drip"] as const) {
	test(`signal-ignoring provider stops promptly on ${reason}`, async () => {
		const controller = new AbortController();
		let release!: () => void;
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const provider = {
			type: "openai", model: "fixture",
			async *complete() {
				if (reason === "call-drip") {
					for (let i = 0; i < 100; i++) {
						await new Promise(resolve => setTimeout(resolve, 1));
						yield { type: "text", content: "." } as const;
					}
				}
				await blocked;
				yield { type: "tool_call", toolCall: { id: "late", name: "Write", input: {} } } as const;
				yield { type: "done", stopReason: "stop" } as const;
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		} satisfies LLMProvider;
		const stream = runProviderAttempt({
			provider,
			request: {
				model: "fixture", messages: [], systemPrompt: "", tools: [],
				maxTokens: 32, signal: controller.signal,
			},
			limits: {
				...readProviderAttemptLimits(), THINKING_TIMEOUT_MS: 1000,
				STALL_TIMEOUT_MS: 1000,
				PROVIDER_CALL_TIMEOUT_MS: (reason === "call" || reason === "call-drip") ? 10 : 1000,
			},
			usage: { input: 0, output: 0 }, contextTokens: 0,
			deadline: reason === "deadline" ? Date.now() + 10 : null, maxMs: 10,
			attempt: { attemptId: "fixture", attemptNumber: 0, provider: "openai" },
			emitLifecycle: () => ({ type: "turn_done" }),
		});
		const events: { type: string; error?: string }[] = [];
		const collected = (async () => {
			for (;;) {
				const next = await stream.next();
				if (next.done) return next.value;
				events.push(next.value);
			}
		})();
		const abortTimer = reason === "caller" ? setTimeout(() => controller.abort(), 10) : undefined;
		let limitTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const outcome = await Promise.race([
				collected,
				new Promise<"blocked">(resolve => {
					limitTimer = setTimeout(() => resolve("blocked"), 150);
				}),
			]);
			expect(outcome).not.toBe("blocked");
			expect(outcome).toEqual({ kind: "failure" });
			expect(events.filter(event => event.type === "error")).toHaveLength(1);
			expect(events.some(event => event.type === "tool_call")).toBe(false);
			if (reason === "caller") expect(events.find(event => event.type === "error")?.error).toBe("Request was aborted.");
			if (reason === "deadline") expect(events[0]?.error).toContain("time limit");
			if ((reason === "call" || reason === "call-drip")) expect(events.find(event => event.type === "error")?.error).toContain("provider call timeout");
		} finally {
			clearTimeout(abortTimer);
			clearTimeout(limitTimer);
			release();
			await collected;
			await stream.return({ kind: "failure" });
		}
	});
}

for (const reason of ["caller", "deadline"] as const) {
	test(`already expired ${reason} does not even construct a provider stream`, async () => {
		const controller = new AbortController();
		if (reason === "caller") controller.abort();
		let invocations = 0;
		const provider: LLMProvider = {
			type: "openai", model: "fixture",
			complete() {
				invocations++;
				return (async function* () {
					yield { type: "done", stopReason: "stop" } as const;
				})();
			},
			async completeSync() { return ""; }, async healthCheck() { return true; }, async listModels() { return []; },
		};
		const stream = runProviderAttempt({
			provider, request: { model: "fixture", messages: [], systemPrompt: "", tools: [], maxTokens: 32, signal: controller.signal },
			limits: readProviderAttemptLimits(), usage: { input: 0, output: 0 }, contextTokens: 0,
			deadline: reason === "deadline" ? Date.now() - 1 : null, maxMs: 1,
			attempt: { attemptId: "pre-cancelled", attemptNumber: 0, provider: "openai" }, emitLifecycle: () => ({ type: "turn_done" }),
		});
		const events: { type: string; error?: string }[] = [];
		for await (const event of stream) events.push(event);
		expect(invocations).toBe(0);
		expect(events.filter(event => event.type === "error")).toHaveLength(1);
		if (reason === "caller") expect(events.find(event => event.type === "error")?.error).toBe("Request was aborted.");
	});
}