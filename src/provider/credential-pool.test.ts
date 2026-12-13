import { describe, expect, it } from "bun:test";
import { withCredentialPool } from "./credential-pool.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "./provider.ts";

const request: CompletionRequest = {
	model: "primary-model",
	systemPrompt: "",
	messages: [],
	tools: [],
	maxTokens: 1,
};

function provider(
	type: LLMProvider["type"],
	model: string,
	events: CompletionEvent[],
	attempted?: string[],
): LLMProvider {
	return {
		type,
		model,
		async *complete(attempt) {
			attempted?.push(attempt.model);
			for (const event of events) yield event;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return [model]; },
	};
}

describe("credential pool", () => {
	it("always tries the first credential first (priority, not round-robin)", async () => {
		const attempted: string[] = [];
		const pool = withCredentialPool([
			provider("ollama", "primary-key", [
				{ type: "text", content: "ok" },
				{ type: "done", stopReason: "stop" },
			], attempted),
			provider("ollama", "reserve-key", [
				{ type: "text", content: "reserve" },
				{ type: "done", stopReason: "stop" },
			], attempted),
		]);

		// Two consecutive requests: both must start with the primary key.
		for (let i = 0; i < 2; i++) {
			for await (const _ of pool.complete(request)) { /* drain */ }
		}

		expect(attempted).toEqual(["primary-key", "primary-key"]);
	});

	it("falls back to the reserve key on a clean 429 from the primary", async () => {
		const attempted: string[] = [];
		const pool = withCredentialPool([
			provider("ollama", "primary-key", [
				{ type: "error", error: "429 status code (no body)", status: 429, retryable: true },
			], attempted),
			provider("ollama", "reserve-key", [
				{ type: "text", content: "recovered" },
				{ type: "done", stopReason: "stop" },
			], attempted),
		]);

		const output: CompletionEvent[] = [];
		for await (const event of pool.complete(request)) output.push(event);

		expect(output.map((e) => e.type)).toEqual(["text", "done"]);
		expect(attempted).toEqual(["primary-key", "reserve-key"]);
	});
});
