import { describe, expect, test } from "bun:test";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import { OpenAIProvider } from "./openai.ts";

const request: CompletionRequest = {
	model: "deepseek-v4.1-flash",
	systemPrompt: "",
	messages: [{ type: "user", content: "Return a short answer." }],
	tools: [],
	maxTokens: 64,
};

class StubProvider extends OpenAIProvider {
	constructor(private readonly events: CompletionEvent[]) {
		super({ type: "deepseek", apiKey: "test-key", model: "deepseek-v4.1-flash" });
	}

	override async *complete(): AsyncGenerator<CompletionEvent> {
		for (const event of this.events) yield event;
	}
}

describe("OpenAIProvider.completeSync reasoning fallback", () => {
	test("returns reasoning when a 200-style stream has no final text", async () => {
		const provider = new StubProvider([
			{ type: "thinking", content: "usable answer from reasoning_content" },
			{ type: "done", stopReason: "stop" },
		]);
		expect(await provider.completeSync(request)).toBe("usable answer from reasoning_content");
	});

	test("prefers final text and never mixes hidden reasoning into it", async () => {
		const provider = new StubProvider([
			{ type: "thinking", content: "private chain" },
			{ type: "text", content: "final answer" },
			{ type: "done", stopReason: "stop" },
		]);
		expect(await provider.completeSync(request)).toBe("final answer");
	});

	test("still throws a provider error instead of converting it into empty output", async () => {
		const provider = new StubProvider([
			{ type: "thinking", content: "partial reasoning" },
			{ type: "error", error: "upstream failed", retryable: false },
		]);
		await expect(provider.completeSync(request)).rejects.toThrow("upstream failed");
	});
});
