// Regression for the post-tool stall: an active background swarm must never
// suspend the finalizing turn indefinitely. waitForPendingUserMessages is
// bounded (SVELKA_FINALIZE_WAIT_MS); when it never resolves the turn still
// completes, and when it delivers messages the turn continues with them.
import { afterEach, describe, expect, it } from "bun:test";
import { runAgent, type EngineEvent } from "./engine.ts";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

function answeringProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			yield { type: "text", content: "done" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["mock"]; },
	};
}

const baseOpts = {
	provider: answeringProvider(),
	systemPrompt: "",
	model: "mock",
	maxTokens: 1,
	tools: [] as never[],
	messages: [{ type: "user", content: "hi" }] as never[],
	executeTool: async () => ({ content: "ok" }),
};

afterEach(() => { delete process.env.SVELKA_FINALIZE_WAIT_MS; });

describe("finalizing wait bound", () => {
	it("a waiter that never resolves still lets the turn complete", async () => {
		process.env.SVELKA_FINALIZE_WAIT_MS = "150";
		const t0 = Date.now();
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			...baseOpts,
			waitForPendingUserMessages: () => new Promise<string[]>(() => {}),
		})) events.push(event);
		const elapsed = Date.now() - t0;
		expect(events.some((e) => e.type === "done" || e.type === "error")).toBe(true);
		expect(elapsed).toBeLessThan(5_000);
	});

	it("a waiter that rejects does not crash the turn", async () => {
		process.env.SVELKA_FINALIZE_WAIT_MS = "150";
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			...baseOpts,
			waitForPendingUserMessages: () => Promise.reject(new Error("boom")),
		})) events.push(event);
		expect(events.some((e) => e.type === "done" || e.type === "error")).toBe(true);
	});

	it("finalization never polls background notifications", async () => {
		let calls = 0;
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			...baseOpts,
			waitForPendingUserMessages: () => { calls++; return Promise.resolve(["background finished"]); },
		})) events.push(event);
		expect(calls).toBe(0);
		expect(events.some((e) => e.type === "done")).toBe(true);
	});

	it("post-tool batch: model continuation happens in the same loop, tools run once", async () => {
		let turns = 0;
		const executed: string[] = [];
		const provider: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(): AsyncGenerator<CompletionEvent> {
				turns++;
				if (turns === 1) {
					yield { type: "text", content: "reading files" };
					yield {
						type: "tool_call",
						toolCall: { id: "t1", name: "Read", input: { file_path: "/a" } },
					};
					yield {
						type: "tool_call",
						toolCall: { id: "t2", name: "Read", input: { file_path: "/b" } },
					};
					yield {
						type: "tool_call",
						toolCall: { id: "t3", name: "Bash", input: { command: "ls" } },
					};
					yield { type: "done", stopReason: "tool_calls" };
				} else {
					yield { type: "text", content: "all results in" };
					yield { type: "done", stopReason: "stop" };
				}
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock"]; },
		};
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			...baseOpts,
			provider,
			executeTool: async (call: { name: string }) => {
				executed.push(call.name);
				return { content: `result ${call.name}` };
			},
		})) events.push(event);
		expect(executed).toEqual(["Read", "Read", "Bash"]);
		expect(turns).toBe(2);
		expect(events.some((e) => e.type === "done")).toBe(true);
	});
});