import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicProvider } from "./anthropic.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";

// F-008 regression: the auth header style was picked with a substring test
// (baseUrl.includes("api.anthropic.com")), so a spoofed host like
// https://api.anthropic.com.evil.example was treated as native Anthropic and
// got x-api-key routing. Pick by exact hostname instead.
const MODEL = "claude-haiku-4-5-20251001";

async function authHeaderFor(baseUrl: string): Promise<{ "x-api-key"?: string; authorization?: string }> {
	let headers: Record<string, string> = {};
	globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		headers = (init?.headers ?? {}) as Record<string, string>;
		return new Response("", { status: 200 });
	}) as typeof fetch;
	const provider = new AnthropicProvider({
		type: "anthropic",
		model: MODEL,
		apiKey: "test-placeholder-not-real",
		baseUrl,
	});
	const request: CompletionRequest = {
		model: MODEL,
		systemPrompt: "s",
		messages: [{ type: "user", content: "hi" }],
		tools: [],
		maxTokens: 8,
	};
	const events: CompletionEvent[] = [];
	for await (const ev of provider.complete(request)) events.push(ev);
	return headers;
}

describe("anthropic auth header picks by exact hostname", () => {
	test("native api.anthropic.com uses x-api-key", async () => {
		const h = await authHeaderFor("https://api.anthropic.com");
		expect(h["x-api-key"]).toBe("test-placeholder-not-real");
		expect(h.authorization).toBeUndefined();
	});

	test("spoofed subdomain api.anthropic.com.evil.example uses Bearer", async () => {
		const h = await authHeaderFor("https://api.anthropic.com.evil.example");
		expect(h.authorization).toBe("Bearer test-placeholder-not-real");
		expect(h["x-api-key"]).toBeUndefined();
	});

	test("proxy URL carrying the substring in a query param uses Bearer", async () => {
		const h = await authHeaderFor("https://proxy.example/?h=api.anthropic.com");
		expect(h.authorization).toBe("Bearer test-placeholder-not-real");
		expect(h["x-api-key"]).toBeUndefined();
	});

	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});
});
