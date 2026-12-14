import { expect, test } from "bun:test";
import { runAgent } from "./engine.ts";
import type { CompletionEvent, CompletionRequest, ToolDefinition } from "../types/core.ts";

test("prefixStableTools preserves tool schemas and sets toolChoice: 'none' during finalization", async () => {
	const previous = process.env.SVELKA_MAX_RUN_INPUT_TOKENS;
	process.env.SVELKA_MAX_RUN_INPUT_TOKENS = "500000";
	try {
		let turn = 0;
		const requests: Array<Omit<CompletionRequest, "signal">> = [];
		const tools: ToolDefinition[] = [
			{ name: "Read", description: "Read file", parametersJsonSchema: { type: "object" } },
			{ name: "Write", description: "Write file", parametersJsonSchema: { type: "object" } },
		];

		const provider = {
			type: "openai" as never,
			model: "mock-model",
			async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
				requests.push({
					model: req.model,
					systemPrompt: req.systemPrompt,
					messages: req.messages,
					tools: req.tools,
					toolChoice: req.toolChoice,
					maxTokens: req.maxTokens,
				});
				turn++;
				if (turn === 1) {
					yield {
						type: "tool_call",
						toolCall: { id: "call_1", name: "Read", input: { path: "x" } },
					};
					yield {
						type: "done",
						stopReason: "tool_calls",
						usage: { input: 300000, output: 10 },
					};
					return;
				}
				if (turn === 2) {
					yield {
						type: "tool_call",
						toolCall: { id: "call_2", name: "Write", input: { path: "y" } },
					};
					yield {
						type: "done",
						stopReason: "tool_calls",
						usage: { input: 300000, output: 10 },
					};
					return;
				}
				// Turn 3: cumulative input budget reached (600k >= 500k)
				yield { type: "text", content: "Final answer after input budget reached." };
				yield {
					type: "done",
					stopReason: "stop",
					usage: { input: 50000, output: 20 },
				};
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["mock-model"]; },
		};

		const events: unknown[] = [];
		for await (const event of runAgent({
			provider,
			model: "mock-model",
			systemPrompt: "You are Nakata.",
			tools,
			maxTokens: 1024,
			prefixStableTools: true,
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "Do some tasks" }],
			maxTurns: 5,
		})) {
			events.push(event);
		}

		expect(requests).toHaveLength(3);
		// Turns 1 and 2: normal execution with full tools
		expect(requests[0]!.tools).toHaveLength(2);
		expect(requests[0]!.toolChoice).toBeUndefined();

		expect(requests[1]!.tools).toHaveLength(2);
		expect(requests[1]!.toolChoice).toBeUndefined();

		// Turn 3: input budget finalized. In legacy mode, tools would be [] destroying the prefix.
		// Under prefixStableTools: true, tool schemas MUST be preserved and toolChoice set to "none".
		expect(requests[2]!.tools).toHaveLength(2);
		expect(requests[2]!.tools[0]!.name).toBe("Read");
		expect(requests[2]!.tools[1]!.name).toBe("Write");
		expect(requests[2]!.toolChoice).toBe("none");

		// The prompt caching prefix hashes between turn 1 and turn 3 for tools are 100% byte-identical.
		expect(requests[2]!.tools).toEqual(requests[0]!.tools);
	} finally {
		if (previous === undefined) delete process.env.SVELKA_MAX_RUN_INPUT_TOKENS;
		else process.env.SVELKA_MAX_RUN_INPUT_TOKENS = previous;
	}
});

test("prefixStableTools preserves strict append-only message prefix across turns by omitting ephemeral planText", async () => {
	let turn = 0;
	const requests: Array<Omit<CompletionRequest, "signal">> = [];
	const provider = {
		type: "openai" as never,
		model: "mock-model",
		async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
			requests.push({
				model: req.model,
				systemPrompt: req.systemPrompt,
				messages: structuredClone(req.messages),
				tools: req.tools,
				toolChoice: req.toolChoice,
				maxTokens: req.maxTokens,
			});
			turn++;
			if (turn === 1) {
				yield {
					type: "tool_call",
					toolCall: { id: "call_1", name: "Read", input: { path: "a.ts" } },
				};
				yield { type: "done", stopReason: "tool_calls", usage: { input: 100, output: 10 } };
				return;
			}
			yield { type: "text", content: "Done" };
			yield { type: "done", stopReason: "stop", usage: { input: 200, output: 10 } };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["mock-model"]; },
	};

	let planCounter = 0;
	for await (const _ of runAgent({
		provider,
		model: "mock-model",
		systemPrompt: "system prompt",
		tools: [{ name: "Read", description: "Read", parametersJsonSchema: {} }],
		maxTokens: 1024,
		prefixStableTools: true,
		currentPlan: () => `Plan revision ${++planCounter}`,
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "start" }],
		maxTurns: 3,
	})) {
		// drain
	}

	expect(requests).toHaveLength(2);
	// In turn 2, messages[0] must equal turn 1's messages[0] (strict append-only prefix).
	// Under prefixStableTools: true, no ephemeral planText was injected at the tail of messages in turn 1.
	const turn1Messages = requests[0]!.messages;
	const turn2Messages = requests[1]!.messages;
	expect(turn2Messages.slice(0, turn1Messages.length)).toEqual(turn1Messages);
});
