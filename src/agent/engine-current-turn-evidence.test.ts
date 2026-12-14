import { describe, expect, test } from "bun:test";
import { type EngineEvent, runAgent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";

function provider(): LLMProvider {
	return {
		type: "openai",
		model: "fixture",
		async *complete() {
			yield { type: "text", content: "Merhaba." } as never;
			yield { type: "done", stopReason: "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
}

function scriptedProvider(turns: Array<EngineEvent[]>): {
	provider: LLMProvider;
	calls: () => number;
} {
	let index = 0;
	let callCount = 0;
	return {
		calls: () => callCount,
		provider: {
			type: "openai",
			model: "fixture",
			async *complete() {
				callCount++;
				for (const event of turns[Math.min(index++, turns.length - 1)] ?? []) {
					yield event as never;
				}
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["fixture"]; },
		},
	};
}

describe("natural-stop completion evidence", () => {
	test("does not treat a historic tool result as work in the current turn", async () => {
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: provider(),
			systemPrompt: "fixture",
			model: "fixture",
			maxTokens: 10,
			tools: [],
			executeTool: async () => ({ content: "unused" }),
			messages: [
				{ type: "user", content: "Yesterday, inspect the project." },
				{ type: "tool_result", toolCallId: "old", toolName: "Read", content: "old evidence" },
				{ type: "user", content: "Merhaba" },
			],
		})) events.push(event);

		const done = events.findLast((event) => event.type === "done");
		expect(done?.outcome).toBe("VERIFIED");
		expect(done?.completionEvidence?.toolCallCount).toBe(0);
		expect(done?.completionEvidence?.expectedMutation).toBe(false);
		expect(done?.completionEvidence?.evidenceComplete).toBe(false);
	});

	test("does not infer a workspace mutation from a read-only tool result", async () => {
		const scripted = scriptedProvider([
			[
				{
					type: "tool_call",
					toolCall: {
						id: "read-1",
						name: "Read",
						input: { path: "src/agent/query.ts" },
					},
				},
				{ type: "done", stopReason: "tool_calls" },
			],
			[
				{ type: "text", content: "Dosyayı okudum." },
				{ type: "done", stopReason: "stop" },
			],
		]);
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: scripted.provider,
			systemPrompt: "fixture",
			model: "fixture",
			maxTokens: 10,
			tools: [],
			executeTool: async () => ({ content: "source read" }),
			messages: [{ type: "user", content: "Dosyayı oku." }],
		})) events.push(event);

		const done = events.findLast((event) => event.type === "done");
		expect(done?.completionEvidence?.toolCallCount).toBe(1);
		expect(done?.completionEvidence?.expectedMutation).toBe(false);
	});

	test("continues after a Turkish present-progress statement", async () => {
		const scripted = scriptedProvider([
			[
				{
					type: "tool_call",
					toolCall: {
						id: "read-1",
						name: "Read",
						input: { path: "src/agent/query.ts" },
					},
				},
				{ type: "done", stopReason: "tool_calls" },
			],
			[
				{ type: "text", content: "Şimdi turn'i erken bitiren karar noktasını buluyorum." },
				{ type: "done", stopReason: "stop" },
			],
			[
				{ type: "text", content: "Kök neden bulundu: query.ts içindeki erken dönüş." },
				{ type: "done", stopReason: "stop" },
			],
		]);
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: scripted.provider,
			systemPrompt: "fixture",
			model: "fixture",
			maxTokens: 10,
			tools: [],
			executeTool: async () => ({ content: "source read" }),
			messages: [{ type: "user", content: "Kök nedeni bul." }],
		})) events.push(event);

		expect(scripted.calls()).toBe(3);
		expect(events.some((event) => event.type === "text" && event.content === "Kök neden bulundu: query.ts içindeki erken dönüş.")).toBe(true);
	});

	test("continues when a tool result is followed by an empty provider stop", async () => {
		const scripted = scriptedProvider([
			[
				{ type: "text", content: "Şimdi asıl kesme noktasını buluyorum." },
				{
					type: "tool_call",
					toolCall: {
						id: "read-1",
						name: "Read",
						input: { path: "src/agent/query.ts" },
					},
				},
				{ type: "done", stopReason: "tool_calls" },
			],
			[{ type: "done", stopReason: "stop" }],
			[
				{ type: "text", content: "Kök neden bulundu." },
				{ type: "done", stopReason: "stop" },
			],
		]);
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: scripted.provider,
			systemPrompt: "fixture",
			model: "fixture",
			maxTokens: 10,
			tools: [],
			executeTool: async () => ({ content: "source read" }),
			messages: [{ type: "user", content: "Kök nedeni bul ve düzelt." }],
		})) events.push(event);

		expect(scripted.calls()).toBe(3);
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
		expect(events.some((event) => event.type === "text" && event.content === "Kök neden bulundu.")).toBe(true);
	});

	test("ends INCONCLUSIVE after the bounded empty post-tool retry without a fallback", async () => {
		const scripted = scriptedProvider([
			[
				{
					type: "tool_call",
					toolCall: {
						id: "read-1",
						name: "Read",
						input: { path: "src/agent/query.ts" },
					},
				},
				{ type: "done", stopReason: "tool_calls" },
			],
			[{ type: "done", stopReason: "stop" }],
			[{ type: "done", stopReason: "stop" }],
			[{ type: "done", stopReason: "stop" }],
			[{ type: "done", stopReason: "stop" }],
		]);
		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: scripted.provider,
			systemPrompt: "fixture",
			model: "fixture",
			maxTokens: 10,
			tools: [],
			executeTool: async () => ({ content: "source read" }),
			messages: [{ type: "user", content: "Kök nedeni bul ve düzelt." }],
		})) events.push(event);

		// Bounded empty-post-tool nudges: medium profile allows 2 nudges, then one
		// forced tool-free attempt. A normal provider stop with no content gets two
		// additional tool-free resamples before the engine finally fails closed:
		// 1 tool call + 3 pre-tool-free empties + 3 tool-free empties = 7 calls.
		expect(scripted.calls()).toBe(7);
		expect(events.filter((event) => event.type === "done")).toHaveLength(0);
		expect(events.filter((event) => event.type === "error")).toHaveLength(1);
		const error = events.find((event) => event.type === "error");
		expect(error?.outcome).toBe("INCONCLUSIVE");
		// Report the missing answer through completion metadata, not invented prose.
		expect(
			events.some(
				(event) =>
					event.type === "text" &&
					typeof event.content === "string" &&
					event.content.includes("Araçlar çalıştı"),
			),
		).toBe(false);
	});
});
