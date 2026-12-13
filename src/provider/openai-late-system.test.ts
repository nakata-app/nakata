// Only the first wire message may be a system message: Qwen chat templates
// reject a later one with 400 "System message must be at the beginning."
// (live on evren qwen3.8-flash-next 2026-10-30). Later system messages
// (engine notices, compaction markers) must reach the wire as user text.
import { afterEach, describe, expect, test } from "bun:test";
import { OpenAIProvider, demoteLateSystemMessages, toOpenAIMessages } from "./openai.ts";
import type { ConversationMessage } from "../types/core.ts";

const history: ConversationMessage[] = [
	{ type: "system", content: "[Context budget: older history omitted]" },
	{ type: "user", content: "hi" },
	{ type: "assistant", content: "hello" },
	{ type: "system", content: "Continue the task." },
	{ type: "user", content: "devam" },
];

describe("demoteLateSystemMessages", () => {
	test("keeps the leading system prompt and turns every later system message into user text", () => {
		const out = demoteLateSystemMessages([
			{ role: "system", content: "You are nakata." },
			...toOpenAIMessages(history, "qwen3.8-flash-next"),
		]);
		expect(out.map((m) => m.role)).toEqual(["system", "user", "user", "assistant", "user", "user"]);
		expect(out[0]).toEqual({ role: "system", content: "You are nakata." });
		expect(out[1]).toEqual({ role: "user", content: "[Context budget: older history omitted]" });
		expect(out[4]).toEqual({ role: "user", content: "Continue the task." });
	});

	test("without a system prompt the history's first system message stays a system message", () => {
		const out = demoteLateSystemMessages(toOpenAIMessages(history, "qwen3.8-flash-next"));
		expect(out[0]).toEqual({ role: "system", content: "[Context budget: older history omitted]" });
		expect(out.filter((m) => m.role === "system")).toHaveLength(1);
	});

	test("a cached system prompt (content parts) is left untouched", () => {
		const lead = { role: "system" as const, content: [{ type: "text" as const, text: "You are nakata." }] };
		const out = demoteLateSystemMessages([lead, { role: "user", content: "hi" }]);
		expect(out[0]).toBe(lead);
	});
});

const originalFetch = globalThis.fetch;
afterEach(() => {
	(globalThis as any).fetch = originalFetch;
});

describe("OpenAIProvider wire body", () => {
	test("a request with mid-history system notices sends exactly one system message, first", async () => {
		const bodies: { messages: { role: string }[] }[] = [];
		(globalThis as any).fetch = async (_url: any, init?: any) => {
			bodies.push(JSON.parse(init?.body ?? "{}"));
			return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const provider = new OpenAIProvider({ type: "openai", model: "qwen3.8-flash-next", apiKey: "k", baseUrl: "http://mock" } as any);
		for await (const _ev of provider.complete({
			model: "qwen3.8-flash-next",
			systemPrompt: "You are nakata.",
			messages: history,
			tools: [],
			maxTokens: 50,
		} as any)) {
			/* drain */
		}
		const roles = bodies[0].messages.map((m) => m.role);
		expect(roles[0]).toBe("system");
		expect(roles.slice(1)).not.toContain("system");
	});
});
