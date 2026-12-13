import { describe, expect, it } from "bun:test";
import { precompactMessages } from "./query-precompact.ts";
import type { ConversationMessage } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

describe("intra-run working set compaction (HARNESS_VALUE_PLAN Item 4)", () => {
	it("precompactMessages summarizes when enabled: true even if thresholdTokens: 0", async () => {
		let summarizeCalled = false;
		const stubProvider: LLMProvider = {
			type: "openai",
			model: "test-model",
			async *complete() {
				yield { type: "text", text: "done" } as never;
			},
			async completeSync(req) {
				summarizeCalled = true;
				return "Summary of earlier working turns.";
			},
			async healthCheck() { return true; },
			async listModels() { return []; },
		};

		const messages: ConversationMessage[] = [
			{ type: "user", content: "Original request" },
			{ type: "assistant", content: "Working on step 1..." },
			{ type: "tool_result", toolCallId: "1", toolName: "Bash", content: "Huge log ".repeat(200) },
			{ type: "assistant", content: "Working on step 2..." },
			{ type: "tool_result", toolCallId: "2", toolName: "Bash", content: "Another log ".repeat(200) },
			{ type: "assistant", content: "Current turn" },
		];

		const result = await precompactMessages(
			{
				provider: stubProvider,
				model: "test-model",
				compact: {
					enabled: true,
					thresholdTokens: 0,
					keepRecent: 2,
				},
			},
			messages,
		);

		expect(result.ok).toBe(true);
		expect(summarizeCalled).toBe(true);
		if (result.ok) {
			expect(result.messages.length).toBeLessThan(messages.length);
			expect(result.messages[0]!.type).toBe("user");
			expect(result.messages[0]!.content).toBe("Original request");
		}
	});

	it("preserves initial messages without calling model when enabled: false", async () => {
		let summarizeCalled = false;
		const stubProvider: LLMProvider = {
			type: "openai",
			model: "test-model",
			async *complete() {
				yield { type: "text", text: "done" } as never;
			},
			async completeSync() {
				summarizeCalled = true;
				return "";
			},
			async healthCheck() { return true; },
			async listModels() { return []; },
		};

		const messages: ConversationMessage[] = [
			{ type: "user", content: "Initial" },
			{ type: "assistant", content: "Turn 1" },
		];

		const result = await precompactMessages(
			{
				provider: stubProvider,
				model: "test-model",
				compact: {
					enabled: false,
					thresholdTokens: 0,
				},
			},
			messages,
		);

		expect(result.ok).toBe(true);
		expect(summarizeCalled).toBe(false);
		if (result.ok) {
			expect(result.messages).toEqual(messages);
		}
	});
});
