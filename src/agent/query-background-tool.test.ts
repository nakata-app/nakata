import { expect, test } from "bun:test";
import { runQuery } from "./query.ts";
import type { LLMProvider } from "../provider/provider.ts";

test("Workflow result stays in the owning turn", async () => {
	let calls = 0;
	const provider = {
		type: "openai",
		model: "fixture",
		async *complete() {
			if (++calls === 1) {
				yield { type: "tool_call", toolCall: { id: "workflow-1", name: "Workflow", input: {} } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "Workflow result consumed in the owning turn." };
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;
	const events: Array<{ type: string; outcome?: string }> = [];
	for await (const event of runQuery({
		provider, model: "fixture", systemPrompt: "", maxTokens: 128,
		tools: [{ name: "Workflow", description: "test", parametersJsonSchema: { type: "object", properties: {} } }],
		messages: [{ type: "user", content: "Run the workflow and use its result" }],
		executeTool: async () => ({ content: "real workflow result" }),
	})) events.push(event);

	expect(calls).toBeGreaterThan(1);
	expect(events.some((event) => event.type === "text")).toBe(true);
	expect(events.find((event) => event.type === "done")?.outcome).toBe("VERIFIED");
}, 15_000);

test("foreground Bash result stays in the owning turn", async () => {
	let calls = 0;
	const provider = {
		type: "openai",
		model: "fixture",
		async *complete() {
			if (++calls === 1) {
				yield { type: "tool_call", toolCall: { id: "bash-1", name: "Bash", input: { command: "git status", run_in_background: false } } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "Bash returned inline; continuing the same turn." };
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;
	const events: Array<{ type: string; outcome?: string }> = [];
	for await (const event of runQuery({
		provider, model: "fixture", systemPrompt: "", maxTokens: 128,
		tools: [{ name: "Bash", description: "test", parametersJsonSchema: { type: "object", properties: {} } }],
		messages: [{ type: "user", content: "Check git status then continue" }],
		executeTool: async () => ({ content: "clean" }),
	})) events.push(event);

	expect(calls).toBeGreaterThan(1);
	expect(events.some((event) => event.type === "text")).toBe(true);
}, 15_000);

test("synchronous read-only tool result stays in the owning turn", async () => {
	let calls = 0;
	const provider = {
		type: "openai",
		model: "fixture",
		async *complete() {
			if (++calls === 1) {
				yield { type: "tool_call", toolCall: { id: "read-1", name: "Read", input: { file_path: "/tmp/x" } } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "Read returned inline." };
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;
	const events: Array<{ type: string; outcome?: string }> = [];
	for await (const event of runQuery({
		provider, model: "fixture", systemPrompt: "", maxTokens: 128,
		tools: [{ name: "Read", description: "test", parametersJsonSchema: { type: "object", properties: {} } }],
		messages: [{ type: "user", content: "Read the file" }],
		executeTool: async () => ({ content: "read result" }),
	})) events.push(event);

	// The Read executes inline and the turn is a clean VERIFIED.
	const done = events.find((event) => event.type === "done");
	expect(done?.outcome).toBe("VERIFIED");
}, 15_000);

test("repeated BashOutput polling does not trigger the generic doom-loop guard", async () => {
	let providerCalls = 0;
	let outputCalls = 0;
	const provider = {
		type: "openai",
		model: "fixture",
		async *complete() {
			providerCalls++;
			if (providerCalls <= 4) {
				yield {
					type: "tool_call",
					toolCall: {
						id: `poll-${providerCalls}`,
						name: "BashOutput",
						input: { bash_id: "bg_test" },
					},
				};
				yield { type: "done", stopReason: "tool_calls" };
				return;
			}
			yield { type: "text", content: "Background run finished; reporting result." };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;

	const events: Array<{ type: string; error?: string }> = [];
	for await (const event of runQuery({
		provider,
		model: "fixture",
		systemPrompt: "",
		maxTokens: 128,
		tools: [{ name: "BashOutput", description: "test", parametersJsonSchema: { type: "object", properties: {} } }],
		messages: [{ type: "user", content: "Watch the background run until it is done" }],
		executeTool: async () => {
			outputCalls++;
			return {
				content: outputCalls < 4
					? "Status: running\ncursor: 0:0\n(no new output)"
					: "Status: exited (code 0)\ncursor: 4:0\ndone",
			};
		},
	})) events.push(event);

	expect(outputCalls).toBe(4);
	expect(providerCalls).toBeGreaterThan(4);
	expect(events.some((event) => event.type === "error" && event.error?.includes("doom loop"))).toBe(false);
	expect(events.some((event) => event.type === "text")).toBe(true);
}, 15_000);

test("unchanged non-blocking BashOutput polls steer and skip redundant repeats", async () => {
	let providerCalls = 0;
	let outputCalls = 0;
	const seenMessages: string[][] = [];
	const provider = {
		type: "openai",
		model: "fixture",
		async *complete(opts: { messages: Array<{ type: string; content?: string }> }) {
			providerCalls++;
			seenMessages.push(
				opts.messages
					.filter((m) => typeof m.content === "string")
					.map((m) => m.content ?? ""),
			);
			yield {
				type: "tool_call",
				toolCall: {
					id: `poll-${providerCalls}`,
					name: "BashOutput",
					input: { bash_id: "bg_stuck" },
				},
			};
			yield { type: "done", stopReason: "tool_calls" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as unknown as LLMProvider;

	const events: Array<{ type: string; error?: string; toolResult?: { content: string } }> = [];
	for await (const event of runQuery({
		provider,
		model: "fixture",
		systemPrompt: "",
		maxTokens: 128,
		tools: [{ name: "BashOutput", description: "test", parametersJsonSchema: { type: "object", properties: {} } }],
		messages: [{ type: "user", content: "Poll forever" }],
		executeTool: async () => {
			outputCalls++;
			return { content: "Status: running\ncursor: 0:0\n(still running)" };
		},
	})) events.push(event);

	expect(outputCalls).toBe(4);
	expect(providerCalls).toBe(6);
	expect(
		seenMessages.some((batch) =>
			batch.some((text) => text.includes("Stop polling BashOutput in a tight loop")),
		),
	).toBe(true);
	const skippedResult = events.find(
		(e) => e.type === "tool_result" && e.toolResult?.content.includes("Skipped redundant non-blocking BashOutput poll"),
	);
	expect(skippedResult).toBeDefined();
	const err = events.find((e) => e.type === "error");
	expect(err?.error).toContain("Skipped redundant non-blocking BashOutput poll");
	expect(err?.error).not.toContain("doom loop");
}, 15_000);

test("blocking wait_seconds or advancing output prevents BashOutput poll skipping", async () => {
	let providerCalls = 0;
	let outputCalls = 0;
	const provider = {
		type: "openai",
		model: "fixture",
		async *complete() {
			providerCalls++;
			if (providerCalls <= 5) {
				yield {
					type: "tool_call",
					toolCall: {
						id: `poll-${providerCalls}`,
						name: "BashOutput",
						input: providerCalls === 5 ? { bash_id: "bg_prog", wait_seconds: 30 } : { bash_id: "bg_prog" },
					},
				};
				yield { type: "done", stopReason: "tool_calls" };
				return;
			}
			yield { type: "text", content: "Observed new output and finished cleanly." };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;

	const events: Array<{ type: string; error?: string }> = [];
	for await (const event of runQuery({
		provider,
		model: "fixture",
		systemPrompt: "",
		maxTokens: 128,
		tools: [{ name: "BashOutput", description: "test", parametersJsonSchema: { type: "object", properties: {} } }],
		messages: [{ type: "user", content: "Monitor with wait_seconds" }],
		executeTool: async () => {
			outputCalls++;
			return {
				content: outputCalls === 5
					? "Status: exited (code 0)\ncursor: 12:0\n--- stdout (since 0) ---\nfinished"
					: "Status: running\ncursor: 0:0\n(no new output)",
			};
		},
	})) events.push(event);

	expect(outputCalls).toBe(5);
	expect(events.some((e) => e.type === "text")).toBe(true);
	expect(events.some((e) => e.type === "error")).toBe(false);
}, 15_000);

test("a repeated poll waits for real exit without speculative model calls", async () => {
	const { spawnBackground, kill } = await import("../tools/bg-process.ts");
	const { bashOutputTool } = await import("../tools/bash-output.ts");
	const { makeExecuteTool, ToolRegistry } = await import("../tools/registry.ts");
	const registry = new ToolRegistry();
	registry.register(bashOutputTool);
	const ctx = { cwd: process.cwd(), env: {} } as import("../tools/types.ts").ToolContext;
	const execute = makeExecuteTool(registry, ctx);
	const { id } = spawnBackground("sleep 1.2; exit 7", ctx);
	let requests = 0;
	const results: string[] = [];
	const provider = {
		type: "openai", model: "fixture",
		async *complete() {
			requests++;
			if (requests <= 2) {
				yield { type: "tool_call", toolCall: { id: `p${requests}`, name: "BashOutput", input: { bash_id: id } } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				expect(results[1]).toContain("Status: exited (code 7)");
				yield { type: "text", content: "The job failed with exit code 7." };
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;
	try {
		for await (const ev of runQuery({
			provider, model: "fixture", systemPrompt: "", maxTokens: 128, maxTurns: 4,
			tools: registry.toDefinitions(), toolIsConcurrencySafe: () => true,
			messages: [{ type: "user", content: "Report the background task's exit code." }],
			executeTool: async call => {
				const result = await execute(call);
				results.push(result.content);
				return result;
			},
		})) {
			if (ev.type === "error") throw new Error(ev.error);
		}
		expect(results[0]).toContain("Status: running");
		expect(results[1]).toContain("Status: exited (code 7)");
		expect(requests).toBe(3);
	} finally { kill(id); }
}, 10_000);

test("two queued messages interrupt separate waits without killing the job", async () => {
	const { spawnBackground, getOutput, kill } = await import("../tools/bg-process.ts");
	const { bashOutputTool } = await import("../tools/bash-output.ts");
	const { makeExecuteTool, ToolRegistry } = await import("../tools/registry.ts");
	const registry = new ToolRegistry();
	registry.register(bashOutputTool);
	let controller = new AbortController();
	const pending: string[] = [];
	const seen: string[] = [];
	const waits: number[] = [];
	const ctx = { cwd: process.cwd(), env: {}, steeringSignal: controller.signal } as import("../tools/types.ts").ToolContext;
	const execute = makeExecuteTool(registry, ctx);
	const { id } = spawnBackground("sleep 8", ctx);
	const provider: LLMProvider = {
		type: "openai", model: "fixture",
		async *complete(request) {
			seen.push(String(request.messages.filter(m => m.type === "user").at(-1)?.content));
			if (seen.length <= 2) {
				yield { type: "tool_call", toolCall: { id: `wait${seen.length}`, name: "BashOutput", input: { bash_id: id, wait_seconds: 5 } } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "Both messages received while the job is running." };
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
	try {
		for await (const ev of runQuery({
			provider, model: "fixture", systemPrompt: "", maxTokens: 128, maxTurns: 4,
			tools: registry.toDefinitions(), toolIsConcurrencySafe: () => true,
			messages: [{ type: "user", content: "start" }],
			steering: {
				signal: () => controller.signal,
				acknowledge: () => { if (controller.signal.aborted) controller = new AbortController(); },
			},
			drainPendingUserMessages: () => pending.splice(0),
			executeTool: async call => {
				const start = performance.now();
				const timer = setTimeout(() => {
					pending.push(`message-${seen.length}`);
					controller.abort();
				}, 80);
				try { return await execute(call); }
				finally { clearTimeout(timer); waits.push(performance.now() - start); }
			},
		})) {
			if (ev.type === "error") throw new Error(ev.error);
		}
		expect(seen).toHaveLength(3);
	expect(seen.slice(1)).toEqual(["message-1", "message-2"]);
		expect(waits).toHaveLength(2);
		for (const ms of waits) {
			expect(ms).toBeGreaterThan(40);
			expect(ms).toBeLessThan(1500);
		}
		expect(getOutput(id)?.running).toBe(true);
	} finally { kill(id); }
}, 7000);
