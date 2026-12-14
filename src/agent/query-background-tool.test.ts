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
