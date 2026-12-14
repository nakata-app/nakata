// Proof that a provider stream which stays ALIVE with an endless drip of
// thinking tokens (re-arming the stall guard forever) is still bounded: the
// absolute per-call timer must abort it with a precise "provider call timeout"
// error instead of hanging the turn without bound. Also proves a normal fast
// call under the cap completes untouched (VERIFIED).
import { describe, expect, it } from "bun:test";
import { runAgent, type EngineEvent } from "./engine.ts";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

function dripProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(request): AsyncGenerator<CompletionEvent> {
			// Endless thinking drip, like a runaway reasoning loop: each event
			// re-arms the stall guard, so only the absolute timer can reap it.
			// Observes the abort signal exactly like the real fetch/SDK providers.
			while (!request.signal?.aborted) {
				await new Promise((r) => setTimeout(r, 10));
				if (request.signal?.aborted) break;
				yield { type: "thinking", content: "still reasoning about this" };
			}
			yield { type: "error", error: "Request was aborted." };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["mock"];
		},
	};
}

function fastProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			yield { type: "text", content: "done quickly" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "done quickly";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["mock"];
		},
	};
}

describe("absolute provider call timeout", () => {
	it("runAgent reaps an endless thinking drip with 'provider call timeout'", async () => {
		const prev = process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS;
		process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS = "200";
		const started = Date.now();
		try {
			const events: EngineEvent[] = [];
			for await (const ev of runAgent({
				provider: dripProvider(),
				systemPrompt: "",
				model: "mock",
				maxTokens: 1024,
				tools: [],
				executeTool: async () => ({ content: "ok" }),
				messages: [{ type: "user", content: "do something" }],
				maxTurns: 2,
			})) {
				events.push(ev);
			}
			const err = events.find((e) => e.type === "error");
			expect(err?.type).toBe("error");
			if (err && err.type === "error") {
				expect(err.error).toContain("provider call timeout");
			}
			// Bounded: must finish in seconds, not hang with the drip.
			expect(Date.now() - started).toBeLessThan(15_000);
		} finally {
			if (prev === undefined) delete process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS;
			else process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS = prev;
		}
	});

	it("a normal fast call under the cap completes VERIFIED", async () => {
		const prev = process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS;
		process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS = "5000";
		try {
			const events: EngineEvent[] = [];
			for await (const ev of runAgent({
				provider: fastProvider(),
				systemPrompt: "",
				model: "mock",
				maxTokens: 1024,
				tools: [],
				executeTool: async () => ({ content: "ok" }),
				messages: [{ type: "user", content: "do something" }],
				maxTurns: 2,
			})) {
				events.push(ev);
			}
			expect(events.find((e) => e.type === "error")).toBeUndefined();
			const done = events.find((e) => e.type === "done");
			expect(done?.outcome).toBe("VERIFIED");
		} finally {
			if (prev === undefined) delete process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS;
			else process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS = prev;
		}
	});
});
