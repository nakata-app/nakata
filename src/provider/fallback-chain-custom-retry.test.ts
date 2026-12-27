// Regression: custom-providers.json fallback legs must route to their own
// baseUrl/key (not OPENAI_BASE_URL) and each chain leg must own its 429 retry
// budget before the chain advances to the next model.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createProviderChain,
	resolveFallbackConfigs,
	resolveProviderConfig,
} from "./index.ts";
import { resetCustomProvidersCacheForTest } from "./custom-providers.ts";
import type { CompletionEvent } from "../types/core.ts";

const tracked = [
	"SVELKA_FALLBACK_MODELS",
	"NAKATA_RUNTIME_HOME",
	"SVELKA_RUNTIME_HOME",
	"OPENAI_BASE_URL",
	"CUSTOM_LLM_BASE_URL",
	"OPENAI_API_KEY",
	"TEST_PRIM_KEY",
	"TEST_BACK_KEY",
] as const;
const saved = new Map<string, string | undefined>();
let tempHome = "";
let servers: Array<ReturnType<typeof Bun.serve>> = [];

function setEnv(name: string, value: string | undefined): void {
	if (!saved.has(name)) saved.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function startServer(handler: (req: Request) => Response | Promise<Response>): string {
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
	servers.push(server);
	return `http://127.0.0.1:${server.port}/v1`;
}

function sseOk(text: string): Response {
	const payload = [
		`data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`,
		`data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`,
		"data: [DONE]",
	].join("\n\n") + "\n\n";
	return new Response(payload, {
		status: 200,
		headers: { "content-type": "text/event-stream; charset=utf-8" },
	});
}

function rateLimited(retryAfterSeconds = "0.01"): Response {
	return new Response(
		JSON.stringify({ error: { message: "temporarily rate-limited upstream", code: 429 } }),
		{
			status: 429,
			headers: { "Content-Type": "application/json", "Retry-After": retryAfterSeconds },
		},
	);
}

beforeEach(() => {
	tempHome = mkdtempSync(join(tmpdir(), "nakata-fallback-custom-"));
	mkdirSync(tempHome, { recursive: true });
	setEnv("NAKATA_RUNTIME_HOME", tempHome);
	setEnv("SVELKA_RUNTIME_HOME", tempHome);
	// Operator-style ambient endpoint that must never capture custom fallbacks.
	setEnv("OPENAI_BASE_URL", "https://bedrock.example.invalid/openai/v1");
	setEnv("OPENAI_API_KEY", "sk-wrong-endpoint");
	setEnv("TEST_PRIM_KEY", "sk-prim");
	setEnv("TEST_BACK_KEY", "sk-back");
});

afterEach(() => {
	for (const server of servers) server.stop(true);
	servers = [];
	resetCustomProvidersCacheForTest();
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	saved.clear();
	if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

function writeCustomProviders(providers: Record<string, unknown>): void {
	writeFileSync(
		join(tempHome, "custom-providers.json"),
		JSON.stringify({ providers }),
	);
	resetCustomProvidersCacheForTest();
}

describe("custom-provider fallback chain", () => {
	test("fallback legs keep their own baseUrl and apiKey", () => {
		writeCustomProviders({
			prim: {
				baseUrl: "https://prim.example.test/v1",
				apiKeyEnv: "TEST_PRIM_KEY",
				stripPrefix: true,
				models: ["prime/model-a:free"],
			},
			back: {
				baseUrl: "https://back.example.test/v1",
				apiKeyEnv: "TEST_BACK_KEY",
				stripPrefix: true,
				models: ["back/model-b:free"],
			},
		});
		setEnv("SVELKA_FALLBACK_MODELS", "back/back/model-b:free");
		const primary = resolveProviderConfig("prim/prime/model-a:free", { explicit: true });
		expect(primary.baseUrl).toBe("https://prim.example.test/v1");

		const fallbacks = resolveFallbackConfigs(primary.model);
		expect(fallbacks).toHaveLength(1);
		expect(fallbacks[0]).toMatchObject({
			type: "custom",
			model: "back/back/model-b:free",
			baseUrl: "https://back.example.test/v1",
			apiKey: "sk-back",
		});
	});

	test("a 429 on the primary retries the same model before advancing the chain", async () => {
		let primaryCalls = 0;
		let fallbackCalls = 0;
		const primaryUrl = startServer(() => {
			primaryCalls++;
			return primaryCalls === 1 ? rateLimited() : sseOk("primary-ok");
		});
		const fallbackUrl = startServer(() => {
			fallbackCalls++;
			return sseOk("fallback-ok");
		});
		writeCustomProviders({
			prim: {
				baseUrl: primaryUrl,
				apiKeyEnv: "TEST_PRIM_KEY",
				stripPrefix: true,
				models: ["prime/model-a:free"],
			},
			back: {
				baseUrl: fallbackUrl,
				apiKeyEnv: "TEST_BACK_KEY",
				stripPrefix: true,
				models: ["back/model-b:free"],
			},
		});
		setEnv("SVELKA_FALLBACK_MODELS", "back/back/model-b:free");

		const chain = createProviderChain(
			resolveProviderConfig("prim/prime/model-a:free", { explicit: true }),
		);
		const events: CompletionEvent[] = [];
		for await (const ev of chain.complete({
			model: "prim/prime/model-a:free",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 16,
		})) {
			events.push(ev);
		}

		expect(primaryCalls).toBe(2);
		expect(fallbackCalls).toBe(0);
		expect(events.filter((e) => e.type === "text").map((e) => e.content).join("")).toBe("primary-ok");
		expect(events.some((e) => e.type === "error")).toBe(false);
	});

	test("after the primary exhausts its retry budget the fallback still answers", async () => {
		let primaryCalls = 0;
		let fallbackCalls = 0;
		const primaryUrl = startServer(() => {
			primaryCalls++;
			return rateLimited();
		});
		const fallbackUrl = startServer(() => {
			fallbackCalls++;
			return sseOk("fallback-ok");
		});
		writeCustomProviders({
			prim: {
				baseUrl: primaryUrl,
				apiKeyEnv: "TEST_PRIM_KEY",
				stripPrefix: true,
				models: ["prime/model-a:free"],
			},
			back: {
				baseUrl: fallbackUrl,
				apiKeyEnv: "TEST_BACK_KEY",
				stripPrefix: true,
				models: ["back/model-b:free"],
			},
		});
		setEnv("SVELKA_FALLBACK_MODELS", "back/back/model-b:free");

		const chain = createProviderChain(
			resolveProviderConfig("prim/prime/model-a:free", { explicit: true }),
		);
		const events: CompletionEvent[] = [];
		for await (const ev of chain.complete({
			model: "prim/prime/model-a:free",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 16,
		})) {
			events.push(ev);
		}

		expect(primaryCalls).toBeGreaterThan(1);
		expect(fallbackCalls).toBe(1);
		expect(events.filter((e) => e.type === "text").map((e) => e.content).join("")).toBe("fallback-ok");
		expect(events.some((e) => e.type === "error")).toBe(false);
	});
});
