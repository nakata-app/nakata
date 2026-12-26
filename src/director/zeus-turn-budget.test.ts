import { describe, expect, test } from "bun:test";
import { type EngineEvent, runAgent } from "../agent/engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionRequest } from "../types/core.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import { ZEUS_PROFILES } from "./profiles.ts";
import { runZeus } from "./zeus.ts";

function makeReadOnlyRegistry(): ToolRegistry {
	const registry = new ToolRegistry();
	registry.register({
		name: "Read",
		description: "Read a file",
		inputSchema: {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
		},
		readOnly: true,
		zeusEligible: true,
		async execute(input) {
			const path = String((input as { path?: string }).path ?? "unknown.ts");
			return { content: `contents of ${path}:1` };
		},
	});
	return registry;
}

describe("Zeus turn-budget finalization & doom-loop recovery", () => {
	test("runAgent with turnBudgetPolicy='finalize' warns at 2 turns left and disables tools on the final turn", async () => {
		const seenToolsCount: number[] = [];
		const seenSystemMessages: string[] = [];
		let callIdx = 0;

		const provider: LLMProvider = {
			type: "openai",
			model: "mock-model",
			async *complete(req: CompletionRequest) {
				callIdx++;
				seenToolsCount.push(req.tools?.length ?? 0);
				for (const m of req.messages) {
					if (m.type === "system" && typeof m.content === "string") {
						seenSystemMessages.push(m.content);
					}
				}
				const toolsDisabled = !req.tools || req.tools.length === 0 || req.toolChoice === "none";
				if (!toolsDisabled) {
					yield {
						type: "tool_call",
						toolCall: { id: `c-${callIdx}`, name: "Read", input: { path: `src/file-${callIdx}.ts` } },
					};
					yield { type: "done", stopReason: "tool_calls" };
					return;
				}
				yield { type: "text", content: "Final synthesized answer." };
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() {
				return "ok";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["mock-model"];
			},
		};

		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider,
			model: "mock-model",
			systemPrompt: "fixture",
			maxTokens: 256,
			maxTurns: 4,
			turnBudgetPolicy: "finalize",
			tools: [{ name: "Read", description: "read", parametersJsonSchema: {} }],
			executeTool: async (call) => ({
				content: `ok ${call.name} ${JSON.stringify(call.input)}`,
			}),
			messages: [{ type: "user", content: "Inspect repository" }],
		})) {
			events.push(ev);
		}

		expect(callIdx).toBe(4);
		expect(seenToolsCount).toEqual([1, 1, 1, 0]);
		expect(seenSystemMessages.some((m) => m.includes("Turn budget warning: 2 turns left (3/4)"))).toBe(true);
		expect(seenSystemMessages.some((m) => m.includes("Final turn (4/4)"))).toBe(true);
		expect(events.some((e) => e.type === "error")).toBe(false);
		expect(events.some((e) => e.type === "text" && e.content === "Final synthesized answer.")).toBe(true);
	});

	test("runZeus scout synthesizes a clean final report instead of hitting max turns exceeded", async () => {
		const scoutMaxTurns = ZEUS_PROFILES.scout.maxTurns;
		let callIdx = 0;
		let sawWarning = false;
		let sawFinalTurn = false;

		const provider: LLMProvider = {
			type: "openai",
			model: "mock-model",
			async *complete(req: CompletionRequest) {
				callIdx++;
				for (const m of req.messages) {
					if (m.type === "system" && typeof m.content === "string") {
						if (m.content.includes("Turn budget warning: 2 turns left")) sawWarning = true;
						if (m.content.includes(`Final turn (${scoutMaxTurns}/${scoutMaxTurns})`)) sawFinalTurn = true;
					}
				}
				const toolsDisabled = !req.tools || req.tools.length === 0 || req.toolChoice === "none";
				if (!toolsDisabled) {
					yield {
						type: "tool_call",
						toolCall: { id: `scout-${callIdx}`, name: "Read", input: { path: `src/mod-${callIdx}.ts` } },
					};
					yield { type: "done", stopReason: "tool_calls" };
					return;
				}
				yield {
					type: "text",
					content: [
						"SUMMARY: Inspected all 19 modules and isolated the root cause.",
						"CONFIDENCE: 88",
						"CLAIM: Module 19 exports the target handler.",
						"EVIDENCE: src/mod-19.ts:1",
						"CONTRADICTIONS: none",
					].join("\n"),
				};
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() {
				return "ok";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["mock-model"];
			},
		};

		const baseCtx: ToolContext = {
			cwd: process.cwd(),
			env: {},
			readFileState: new Map(),
		};

		const result = await runZeus(
			{ type: "scout", task: "Map the repository structure" },
			{
				provider,
				model: "mock-model",
				maxTokens: 512,
				baseRegistry: makeReadOnlyRegistry(),
				baseCtx,
				lessonRetriever: () => "",
			},
		);

		expect(callIdx).toBe(scoutMaxTurns);
		expect(sawWarning).toBe(true);
		expect(sawFinalTurn).toBe(true);
		expect(result.isError).toBe(false);
		expect(result.summary).not.toContain("PARTIAL");
		expect(result.summary).not.toContain("max turns");
		expect(result.summary).toContain("Inspected all 19 modules");
		expect(result.hasUnverified).toBe(false);
		expect(result.effectiveConfidence).toBe(88);
	});

	test("runZeus recovers from repeated identical tool loops with a tool-free report", async () => {
		let callIdx = 0;

		const provider: LLMProvider = {
			type: "openai",
			model: "mock-model",
			async *complete(req: CompletionRequest) {
				callIdx++;
				const toolsDisabled = !req.tools || req.tools.length === 0 || req.toolChoice === "none";
				if (!toolsDisabled) {
					yield {
						type: "tool_call",
						toolCall: { id: `dup-${callIdx}`, name: "Read", input: { path: "src/same.ts" } },
					};
					yield { type: "done", stopReason: "tool_calls" };
					return;
				}
				yield {
					type: "text",
					content: [
						"SUMMARY: Recovered after repeated read with gathered findings.",
						"CONFIDENCE: 80",
						"CLAIM: src/same.ts was read successfully.",
						"EVIDENCE: src/same.ts:1",
						"CONTRADICTIONS: none",
					].join("\n"),
				};
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() {
				return "ok";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["mock-model"];
			},
		};

		const baseCtx: ToolContext = {
			cwd: process.cwd(),
			env: {},
			readFileState: new Map(),
		};

		const result = await runZeus(
			{ type: "scout", task: "Check src/same.ts" },
			{
				provider,
				model: "mock-model",
				maxTokens: 512,
				baseRegistry: makeReadOnlyRegistry(),
				baseCtx,
				lessonRetriever: () => "",
			},
		);

		expect(result.isError).toBe(false);
		expect(result.summary).toContain("Recovered after repeated read");
		expect(callIdx).toBeLessThan(20);
	});
});
