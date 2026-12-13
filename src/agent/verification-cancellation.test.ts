import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";
import { runVerification } from "./verification.ts";

const messages: ConversationMessage[] = [
	{ type: "user", content: "change the file" },
	{ type: "assistant", content: "done" },
];

function provider(completeSync: LLMProvider["completeSync"]): LLMProvider {
	return {
		type: "openai",
		model: "verifier",
		async *complete() { yield { type: "done", stopReason: "stop" }; },
		completeSync,
		async healthCheck() { return true; },
		async listModels() { return ["verifier"]; },
	};
}

describe("verification cancellation", () => {
	test("a pre-aborted signal prevents the verifier request", async () => {
		const controller = new AbortController();
		controller.abort(new Error("operator interrupt"));
		let calls = 0;
		let threw = false;
		try {
			await runVerification(
				messages,
				provider(async () => { calls++; return "VERDICT: PASS"; }),
				"verifier",
				{ actorModel: "actor", signal: controller.signal },
			);
		} catch {
			threw = true;
		}
		expect(threw).toBe(true);
		expect(calls).toBe(0);
	});

	test("abort during a verifier call does not fall through to another model", async () => {
		const controller = new AbortController();
		let calls = 0;
		let sawSignal = false;
		let threw = false;
		try {
			await runVerification(
				messages,
				provider(async (request) => {
					calls++;
					sawSignal = request.signal === controller.signal;
					controller.abort(new Error("operator interrupt"));
					return "VERDICT: PASS";
				}),
				"verifier",
				{ actorModel: "actor", fallbackModels: ["fallback"], signal: controller.signal },
			);
		} catch {
			threw = true;
		}
		expect(threw).toBe(true);
		expect(sawSignal).toBe(true);
		expect(calls).toBe(1);
	});
});
