import { describe, expect, test } from "bun:test";
import {
	DEFAULT_MAX_CONSECUTIVE_PINGS,
	KEEPALIVE_TIMEOUT_MS,
	PromptCacheKeepalive,
} from "./cache-keepalive.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionRequest, ConversationMessage } from "../types/core.ts";

function fakeProvider(onComplete?: (req: CompletionRequest) => void): LLMProvider {
	return {
		type: "openai",
		model: "test-model",
		complete: async function* () {},
		completeSync: async (req: CompletionRequest) => {
			onComplete?.(req);
			return "ok";
		},
		healthCheck: async () => true,
		listModels: async () => ["test-model"],
	};
}

describe("PromptCacheKeepalive", () => {
	test("skips ping when messages length is less than 2", async () => {
		let completed = false;
		const provider = fakeProvider(() => { completed = true; });
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "test-model",
			getSystemPrompt: () => "sys prompt",
			getTools: () => [],
			getMessages: () => [{ type: "user", content: "hi" }],
			isBusy: () => false,
			minPromptChars: 0,
		});

		const sent = await keepalive.executePing();
		expect(sent).toBe(false);
		expect(completed).toBe(false);
		expect(keepalive.pingCount).toBe(0);
	});

	test("skips ping when prompt is below minimum characters threshold", async () => {
		let completed = false;
		const provider = fakeProvider(() => { completed = true; });
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "test-model",
			getSystemPrompt: () => "sys",
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "m1" },
				{ type: "assistant", content: "m2" },
			],
			isBusy: () => false,
			minPromptChars: 50_000,
		});

		const sent = await keepalive.executePing();
		expect(sent).toBe(false);
		expect(completed).toBe(false);
	});

	test("skips ping when session is busy", async () => {
		let completed = false;
		const provider = fakeProvider(() => { completed = true; });
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "test-model",
			getSystemPrompt: () => "sys prompt".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "m1" },
				{ type: "assistant", content: "m2" },
			],
			isBusy: () => true,
			minPromptChars: 0,
		});

		const sent = await keepalive.executePing();
		expect(sent).toBe(false);
		expect(completed).toBe(false);
	});

	test("pings through a busy turn while a tool is executing", async () => {
		// Mid-turn regression: a long build/test/fetch is the one window where
		// the prompt-cache TTL lapses; the ping must go through while the tool
		// runs, not wait for the turn to end.
		let completed = false;
		let skipReason = "";
		const provider = fakeProvider(() => { completed = true; });
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "test-model",
			getSystemPrompt: () => "sys prompt".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "m1" },
				{ type: "assistant", content: "m2" },
			],
			isBusy: () => true,
			isToolRunning: () => true,
			minPromptChars: 0,
			onPing: (status, details) => {
				if (status === "skipped") skipReason = details ?? "";
			},
		});

		const sent = await keepalive.executePing();
		expect(sent).toBe(true);
		expect(completed).toBe(true);
		expect(keepalive.pingCount).toBe(1);
		expect(skipReason).toBe("");
	});

	test("provider_streaming skip reschedules instead of killing the chain", async () => {
		// Chain-death regression: while a provider response streams the ping is
		// skipped, but the next tick must still be scheduled so a tool that
		// starts later (isToolRunning flips true) still gets pings.
		let completed = false;
		let skipReason = "";
		const provider = fakeProvider(() => { completed = true; });
		let toolRunning = false;
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "test-model",
			getSystemPrompt: () => "sys prompt".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "m1" },
				{ type: "assistant", content: "m2" },
			],
			isBusy: () => true,
			isToolRunning: () => toolRunning,
			minPromptChars: 0,
			intervalMs: 5,
			onPing: (status, details) => {
				if (status === "skipped") skipReason = details ?? "";
			},
		});

		// Provider streaming: skip, but the chain survives.
		const first = await keepalive.executePing();
		expect(first).toBe(false);
		expect(completed).toBe(false);
		expect(skipReason).toBe("provider_streaming");

		// The skipped tick rescheduled: a scheduled timer must fire the ping
		// once the tool phase begins (isToolRunning → true).
		toolRunning = true;
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(completed).toBe(true);
		keepalive.disarm();
	});

	test("dispatches keepalive ping with correct options and appends ephemeral user message", async () => {
		let capturedRequest: CompletionRequest | null = null;
		const provider = fakeProvider((req) => { capturedRequest = req; });
		const messages: ConversationMessage[] = [
			{ type: "user", content: "write a poem about space" },
			{ type: "assistant", content: "stars shining in the void" },
		];

		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "custom-model",
			getSystemPrompt: () => "system prompt".repeat(100),
			getTools: () => [{ name: "t1", description: "d1", parametersJsonSchema: {} }],
			getMessages: () => messages,
			isBusy: () => false,
			minPromptChars: 0,
		});

		const sent = await keepalive.executePing();
		expect(sent).toBe(true);
		expect(keepalive.pingCount).toBe(1);
		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest!.model).toBe("custom-model");
		expect(capturedRequest!.isKeepalive).toBe(true);
		expect(capturedRequest!.maxTokens).toBe(1);
		expect(capturedRequest!.toolChoice).toBe("none");
		expect(capturedRequest!.tools.length).toBe(1);
		expect(capturedRequest!.tools[0]!.name).toBe("t1");
		// Last message in capturedRequest should be ephemeral user message
		expect(capturedRequest!.messages.length).toBe(3);
		expect(capturedRequest!.messages[2]!.type).toBe("user");
		expect(capturedRequest!.messages[2]!.content).toBe(" ");
	});

	test("caps at maxPings during an idle period", async () => {
		let pingCount = 0;
		const provider = fakeProvider(() => { pingCount++; });
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "test-model",
			getSystemPrompt: () => "sys prompt".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "m1" },
				{ type: "assistant", content: "m2" },
			],
			isBusy: () => false,
			minPromptChars: 0,
			maxPings: 2,
		});

		expect(await keepalive.executePing()).toBe(true);
		expect(await keepalive.executePing()).toBe(true);
		// 3rd ping should be rejected because maxPings is 2
		expect(await keepalive.executePing()).toBe(false);
		expect(pingCount).toBe(2);
		expect(keepalive.pingCount).toBe(2);

		// Disarming resets ping count
		keepalive.disarm();
		expect(keepalive.pingCount).toBe(0);
	});

	test("handles provider errors gracefully without throwing", async () => {
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			complete: async function* () {},
			completeSync: async () => {
				throw new Error("503 Service Unavailable");
			},
			healthCheck: async () => false,
			listModels: async () => [],
		};

		let loggedError = "";
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "test-model",
			getSystemPrompt: () => "sys prompt".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "m1" },
				{ type: "assistant", content: "m2" },
			],
			isBusy: () => false,
			minPromptChars: 0,
			onPing: (status, details) => {
				if (status === "error") loggedError = details ?? "";
			},
		});

		const sent = await keepalive.executePing();
		expect(sent).toBe(false);
		expect(loggedError).toBe("503 Service Unavailable");
		expect(keepalive.pingCount).toBe(0);
	});

	test("uses live snapshot, forwards cacheSessionId, and preserves undefined temperature by default", async () => {
		let captured: CompletionRequest | null = null;
		const provider = fakeProvider((req) => { captured = req; });
		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "stale-model",
			getSystemPrompt: () => "stale-sys",
			getTools: () => [],
			getMessages: () => [{ type: "user", content: "stale" }],
			getCacheSessionId: () => "session-xyz",
			getSnapshot: () => ({
				model: "orcache/deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "live system prompt".repeat(20),
				messages: [
					{ type: "user", content: "live user prompt" },
					{ type: "assistant", content: "live assistant answer" },
				],
				tools: [{ name: "Read", description: "read", parametersJsonSchema: {} }],
			}),
			isBusy: () => false,
			minPromptChars: 0,
		});

		expect(await keepalive.executePing()).toBe(true);
		expect(captured).not.toBeNull();
		const req = captured!;
		expect(req.model).toBe("orcache/deepseek/deepseek-v4.1-flash-1214");
		expect(req.cacheSessionId).toBe("session-xyz");
		expect(req.temperature).toBeUndefined();
		expect(req.tools.map((t) => t.name)).toEqual(["Read"]);
		expect(req.messages.length).toBe(3);
		expect(req.messages[0]?.content).toBe("live user prompt");
	});

	test("forwards reasoningEffort from snapshot or fallback getter so keepalive matches real turn KV bucket", async () => {
		const captured: CompletionRequest[] = [];
		const provider = fakeProvider((req) => { captured.push(req); });

		const keepaliveWithSnapshot = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "orcache/deepseek/deepseek-v4.1-flash-1214",
			getSystemPrompt: () => "sys",
			getTools: () => [],
			getMessages: () => [],
			getReasoningEffort: () => "low",
			getSnapshot: () => ({
				model: "orcache/deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "live sys".repeat(20),
				messages: [
					{ type: "user", content: "u1" },
					{ type: "assistant", content: "a1" },
				],
				tools: [],
				reasoningEffort: "medium",
			}),
			isBusy: () => false,
			minPromptChars: 0,
		});
		expect(await keepaliveWithSnapshot.executePing()).toBe(true);
		expect(captured[0]?.reasoningEffort).toBe("medium");

		const keepaliveWithFallback = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "orcache/deepseek/deepseek-v4.1-flash-1214",
			getSystemPrompt: () => "sys".repeat(30),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "u1" },
				{ type: "assistant", content: "a1" },
			],
			getReasoningEffort: () => "high",
			isBusy: () => false,
			minPromptChars: 0,
		});
		expect(await keepaliveWithFallback.executePing()).toBe(true);
		expect(captured[1]?.reasoningEffort).toBe("high");
	});

	test("uses 25s timeout and 7-ping (~30m) idle default budget", () => {
		expect(KEEPALIVE_TIMEOUT_MS).toBe(25_000);
		expect(DEFAULT_MAX_CONSECUTIVE_PINGS).toBe(7);
	});

	test("reschedules after a transient timeout and resets failure counter once recovered", async () => {
		let attempts = 0;
		const statuses: Array<{ status: string; details?: string }> = [];
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			complete: async function* () {},
			completeSync: async (req: CompletionRequest) => {
				attempts++;
				if (attempts === 1) {
					return await new Promise<string>((_resolve, reject) => {
						req.signal?.addEventListener("abort", () => {
							const e = new Error("Aborted");
							e.name = "AbortError";
							reject(e);
						});
					});
				}
				return "ok";
			},
			healthCheck: async () => true,
			listModels: async () => [],
		};

		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "glm-5.3",
			getSystemPrompt: () => "sys".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "u1" },
				{ type: "assistant", content: "a1" },
			],
			isBusy: () => false,
			minPromptChars: 0,
			intervalMs: 15,
			timeoutMs: 10,
			maxPings: 2,
			maxFailureRetries: 3,
			onPing: (status, details) => statuses.push({ status, details }),
		});

		const firstOk = await keepalive.executePing();
		expect(firstOk).toBe(false);
		expect(statuses[0]).toEqual({ status: "aborted", details: "timeout" });

		await new Promise((r) => setTimeout(r, 40));
		keepalive.disarm();
		expect(attempts).toBeGreaterThanOrEqual(2);
		expect(statuses.some((s) => s.status === "sent")).toBe(true);
	});

	test("stops retrying after maxFailureRetries consecutive errors and never reschedules after explicit disarm", async () => {
		let calls = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			complete: async function* () {},
			completeSync: async () => {
				calls++;
				throw new Error("429 upstream");
			},
			healthCheck: async () => false,
			listModels: async () => [],
		};

		const keepalive = new PromptCacheKeepalive({
			getProvider: () => provider,
			getModel: () => "z-ai/glm-5.3:free",
			getSystemPrompt: () => "sys".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "u1" },
				{ type: "assistant", content: "a1" },
			],
			isBusy: () => false,
			minPromptChars: 0,
			intervalMs: 8,
			maxFailureRetries: 2,
		});

		await keepalive.executePing();
		await new Promise((r) => setTimeout(r, 45));
		// 1 initial attempt + 1 retry (consecutiveFailures reaches maxFailureRetries = 2 and halts)
		expect(calls).toBe(2);
		keepalive.disarm();

		let inFlightAborted = false;
		const hangingProvider: LLMProvider = {
			type: "openai",
			model: "test-model",
			complete: async function* () {},
			completeSync: async (req: CompletionRequest) =>
				await new Promise<string>((_resolve, reject) => {
					req.signal?.addEventListener("abort", () => {
						inFlightAborted = true;
						const e = new Error("Aborted");
						e.name = "AbortError";
						reject(e);
					});
				}),
			healthCheck: async () => true,
			listModels: async () => [],
		};
		let callsAfterDisarm = 0;
		const countedProvider: LLMProvider = {
			...hangingProvider,
			completeSync: async (req) => {
				callsAfterDisarm++;
				return hangingProvider.completeSync!(req);
			},
		};
		const KA2 = new PromptCacheKeepalive({
			getProvider: () => countedProvider,
			getModel: () => "glm-5.3",
			getSystemPrompt: () => "sys".repeat(100),
			getTools: () => [],
			getMessages: () => [
				{ type: "user", content: "u1" },
				{ type: "assistant", content: "a1" },
			],
			isBusy: () => false,
			minPromptChars: 0,
			intervalMs: 10,
			timeoutMs: 500,
			maxFailureRetries: 3,
		});
		const p = KA2.executePing();
		await new Promise((r) => setTimeout(r, 5));
		KA2.disarm();
		expect(await p).toBe(false);
		expect(inFlightAborted).toBe(true);
		await new Promise((r) => setTimeout(r, 30));
		expect(callsAfterDisarm).toBe(1);
	});
});
