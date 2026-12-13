import { describe, expect, test } from "bun:test";
import { runAgent, type EngineEvent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function makeInterruptibleProvider(seenMessages: string[]): LLMProvider {
	let calls = 0;
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(request): AsyncGenerator<CompletionEvent> {
			calls += 1;
			seenMessages.push(String(request.messages.at(-1)?.content ?? ""));
			if (calls === 1) {
				yield { type: "thinking", content: "old provider stream" };
				await new Promise<void>((resolve) => {
					if (request.signal?.aborted) return resolve();
					request.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return;
			}
			yield { type: "text", content: "handled" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["mock"];
		},
	};
}

describe("provider steering", () => {
	test("aborts only the provider stream and folds the queued message into the next call", async () => {
		const steeringAc = new AbortController();
		const seenMessages: string[] = [];
		const events: EngineEvent[] = [];
		const iterator = runAgent({
			provider: makeInterruptibleProvider(seenMessages),
			systemPrompt: "",
			model: "mock",
			maxTokens: 128,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "initial" }],
			maxTurns: 3,
			drainPendingUserMessages: () => {
				if (seenMessages.length < 1) return [];
				return seenMessages.length === 1 ? ["queued now"] : [];
			},
			steering: {
				signal: () => steeringAc.signal,
				acknowledge: () => {},
			},
		});

		let first = await iterator.next();
		while (!first.done && first.value?.type !== "thinking") {
			events.push(first.value as EngineEvent);
			first = await iterator.next();
		}
		events.push(first.value as EngineEvent);
		expect(first.value?.type).toBe("thinking");
		steeringAc.abort();
		for await (const event of iterator) events.push(event);

		expect(seenMessages).toEqual(["initial", "queued now"]);
		expect(events.some((event) => event.type === "steered" && event.content === "queued now")).toBe(true);
		expect(events.some((event) => event.type === "text" && event.content === "handled")).toBe(true);
	});
});
