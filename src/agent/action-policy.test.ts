import { describe, expect, it } from "bun:test";
import { resolveActionDecision } from "./action-policy.ts";

const tools = [{ name: "Read", description: "read", parametersJsonSchema: { type: "object" } }];

describe("resolveActionDecision", () => {
	it("maps a known discrete action directly to a ToolCall", () => {
		expect(resolveActionDecision({ action: "Read", input: { path: "x" }, confidence: 0.9 }, tools, 2)).toEqual({
			id: "action-policy-2-Read", name: "Read", input: { path: "x" },
		});
	});
	it("fails closed for unknown or invalid actions", () => {
		expect(resolveActionDecision({ action: "Write", input: {} }, tools, 0)).toBeNull();
		expect(resolveActionDecision({ action: "Read", input: {}, confidence: 2 }, tools, 0)).toBeNull();
	});
});

it("engine can execute a policy-selected action without a provider decode", async () => {
	const { runAgent } = await import("./engine.ts");
	let providerCalls = 0;
	let toolCalls = 0;
	const events = [];
	for await (const event of runAgent({
		provider: {
			type: "openai",
			async *stream() { providerCalls++; yield { type: "done", stopReason: "stop" }; },
		} as any,
		systemPrompt: "test",
		model: "test",
		maxTokens: 32,
		tools,
		executeTool: async () => { toolCalls++; return { content: "read-result" }; },
		messages: [{ type: "user", content: "read x" }],
		maxTurns: 1,
		actionPolicy: { select: async () => ({ action: "Read", input: { path: "x" }, confidence: 1 }) },
	})) events.push(event);
	expect(providerCalls).toBe(0);
	expect(toolCalls).toBe(1);
	expect(events.some((event) => event.type === "tool_call")).toBe(true);
});


it("telemetry records selection, fallback and fail-soft policy errors", async () => {
	const { withActionPolicyTelemetry } = await import("./action-policy.ts");
	const metrics = { attempts: 0, selected: 0, fallbacks: 0, invalid: 0, latencyMs: 0 };
	let turn = 0;
	const wrapped = withActionPolicyTelemetry({
		select: async () => {
			turn++;
			if (turn === 1) return { action: "Read", input: {} };
			if (turn === 2) return null;
			throw new Error("policy failed");
		},
	}, metrics);
	const context = { messages: [], tools, turn: 0 };
	expect(await wrapped.select(context)).toEqual({ action: "Read", input: {} });
	expect(await wrapped.select(context)).toBeNull();
	expect(await wrapped.select(context)).toBeNull();
	expect(metrics.attempts).toBe(3);
	expect(metrics.selected).toBe(1);
	expect(metrics.fallbacks).toBe(2);
	expect(metrics.invalid).toBe(1);
	expect(metrics.latencyMs).toBeGreaterThanOrEqual(0);
});


it("deterministic policy selects only explicit read-only commands", async () => {
	const { createDeterministicReadPolicy } = await import("./action-policy.ts");
	const policy = createDeterministicReadPolicy();
	const definitions = ["Read", "LS", "Glob", "Grep", "Edit"].map((name) => ({ name, description: name, parametersJsonSchema: { type: "object" } }));
	const choose = (content: string) => policy.select({ messages: [{ type: "user", content }], tools: definitions, turn: 0 });
	expect(await choose("read src/index.ts")).toEqual({ action: "Read", input: { file_path: "src/index.ts" }, confidence: 1 });
	expect(await choose("grep TODO")).toEqual({ action: "Grep", input: { pattern: "TODO" }, confidence: 1 });
	expect(await choose("edit src/index.ts")).toBeNull();
	expect(await choose("please read src/index.ts")).toBeNull();
	expect(await policy.select({ messages: [{ type: "user", content: "read src/index.ts" }], tools: definitions, turn: 1 })).toBeNull();
});
