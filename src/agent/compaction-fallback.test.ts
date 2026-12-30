import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compact, estimateTokens, prepareSummaryInput, summarizeWithModelFallback } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import { withFallback } from "./fallback.ts";
import { resetCustomProvidersCacheForTest } from "../provider/custom-providers.ts";
import type { ConversationMessage } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

const messages: ConversationMessage[] = Array.from({ length: 10 }, (_, i) => ({
	type: i % 2 ? "assistant" : "user",
	content: `mesaj ${i}`,
}));

type Step = { ok: boolean; text?: string; error?: string };

function scriptingProvider(script: Step[], seen: string[]): LLMProvider {
	let n = 0;
	return {
		completeSync: async (request: { model?: string }) => {
			seen.push(request.model ?? "?");
			const step = script[Math.min(n++, script.length - 1)]!;
			if (!step.ok) throw new Error(step.error ?? "boom");
			return step.text ?? "";
		},
	} as unknown as LLMProvider;
}

const TRACKED_ENV = [
	"SVELKA_SMALL_FAST_MODEL",
	"NAKATA_SMALL_FAST_MODEL",
	"SVELKA_FALLBACK_MODELS",
	"NAKATA_FALLBACK_MODELS",
	"NAKATA_RUNTIME_HOME",
	"SVELKA_RUNTIME_HOME",
	"TEST_COMPACT_FB_OR_KEY",
	"OLLAMA_BASE_URL",
	"OLLAMA_API_KEY",
] as const;
const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

beforeEach(() => {
	for (const key of TRACKED_ENV) {
		if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
	resetCustomProvidersCacheForTest();
});

afterEach(() => {
	resetCustomProvidersCacheForTest();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const [key, val] of savedEnv) {
		if (val === undefined) delete process.env[key];
		else process.env[key] = val;
	}
	savedEnv.clear();
});

describe("summarizeWithModelFallback", () => {
	it("429 sonrasi ayni modelde tekrar dener", async () => {
		delete process.env.SVELKA_SMALL_FAST_MODEL;
		const seen: string[] = [];
		const provider = scriptingProvider(
			[
				{ ok: false, error: "429 too many requests" },
				{ ok: true, text: "ozet" },
			],
			seen,
		);
		const out = await summarizeWithModelFallback(provider, "model-a", "sys", messages, 4096);
		expect(out).toBe("ozet");
		expect(seen).toEqual(["model-a", "model-a"]);
	});

	it("override tanimliysa ikinci deneme override modelde olur", async () => {
		process.env.SVELKA_SMALL_FAST_MODEL = "yedek-model";
		const seen: string[] = [];
		const provider = scriptingProvider(
			[
				{ ok: false, error: "overloaded, try again later" },
				{ ok: true, text: "ozet" },
			],
			seen,
		);
		const out = await summarizeWithModelFallback(provider, "model-a", "sys", messages, 4096);
		expect(out).toBe("ozet");
		expect(seen).toEqual(["model-a", "yedek-model"]);
	});

	it("model-disi hata tekrar denenmeden firlar", async () => {
		delete process.env.SVELKA_SMALL_FAST_MODEL;
		const seen: string[] = [];
		const provider = scriptingProvider([{ ok: false, error: "boom" }], seen);
		await expect(summarizeWithModelFallback(provider, "model-a", "sys", messages, 4096)).rejects.toThrow(
			"boom",
		);
		expect(seen).toEqual(["model-a"]);
	});
});

describe("compactAnchored fallback baglantisi", () => {
	it("ozet cagrisi 429 verirse fallback ile tamamlar", async () => {
		delete process.env.SVELKA_SMALL_FAST_MODEL;
		const seen: string[] = [];
		const provider = scriptingProvider(
			[
				{ ok: false, error: "429 too many requests" },
				{ ok: true, text: "<summary>tamam</summary>" },
			],
			seen,
		);
		const result = await compactAnchored(messages, provider, "model-a");
		expect(result.summary).toContain("tamam");
		expect(seen.length).toBe(2);
	});
});

describe("compaction freeze hardening (budget + timeout + overflow shrink)", () => {
	it("prepareSummaryInput strips old thinking/images and bounds oversized history under budget", () => {
		const hugeHistory: ConversationMessage[] = [
			{ type: "user", content: "Original task", images: [{ mediaType: "image/png", data: "AAAA" }] },
			...Array.from({ length: 60 }, (_, idx): ConversationMessage[] => [
				{
					type: "assistant",
					content: `step ${idx}`,
					thinking: "R".repeat(6_000),
					toolCalls: [{ id: `tc-${idx}`, name: "Bash", input: { command: `echo ${idx}` } }],
				},
				{
					type: "tool_result",
					toolCallId: `tc-${idx}`,
					toolName: "Bash",
					content: `line-${idx}\n${"X".repeat(12_000)}\ntail-${idx}`,
				},
			]).flat(),
		];
		const req: ConversationMessage = { type: "user", content: "Summarize everything." };
		const before = estimateTokens(hugeHistory);
		expect(before).toBeGreaterThan(200_000);

		const bounded = prepareSummaryInput(hugeHistory, req, { summaryBudgetTokens: 20_000 });
		expect(bounded.at(-1)).toEqual(req);
		expect(estimateTokens(bounded)).toBeLessThanOrEqual(20_500);
		expect(bounded.some((m) => m.type === "assistant" && Boolean(m.thinking))).toBe(false);
		expect(bounded.some((m) => m.type === "user" && Boolean(m.images?.length))).toBe(false);
	});

	it("summarizeWithModelFallback aborts a hung provider on timeout without double-hanging the same model", async () => {
		delete process.env.SVELKA_SMALL_FAST_MODEL;
		const seen: string[] = [];
		let observedAbort = false;
		const hangingProvider = {
			completeSync: async (request: { model?: string; signal?: AbortSignal }) => {
				seen.push(request.model ?? "?");
				return await new Promise<string>((_resolve, reject) => {
					request.signal?.addEventListener("abort", () => {
						observedAbort = true;
						reject(new Error("aborted"));
					});
				});
			},
		} as unknown as LLMProvider;

		await expect(
			summarizeWithModelFallback(hangingProvider, "deepseek-v4.1-flash", "sys", messages, 4096, undefined, {
				timeoutMs: 40,
			}),
		).rejects.toThrow("timed out");
		expect(observedAbort).toBe(true);
		expect(seen).toEqual(["deepseek-v4.1-flash"]);
	});

	it("summarizeWithModelFallback falls back to override model after primary timeout", async () => {
		process.env.SVELKA_SMALL_FAST_MODEL = "fast-backup";
		const seen: string[] = [];
		const provider = {
			completeSync: async (request: { model?: string; signal?: AbortSignal }) => {
				seen.push(request.model ?? "?");
				if (request.model === "primary-slow") {
					return await new Promise<string>(() => {});
				}
				return "<summary>recovered on backup</summary>";
			},
		} as unknown as LLMProvider;

		const out = await summarizeWithModelFallback(provider, "primary-slow", "sys", messages, 4096, undefined, {
			timeoutMs: 40,
		});
		expect(out).toContain("recovered on backup");
		expect(seen).toEqual(["primary-slow", "fast-backup"]);
	});

	it("halves summary input budget on context-overflow retry instead of resending identical payload", async () => {
		delete process.env.SVELKA_SMALL_FAST_MODEL;
		const tokenCounts: number[] = [];
		const largeMsgs: ConversationMessage[] = [
			...Array.from({ length: 40 }, (_, i): ConversationMessage => ({
				type: i % 2 === 0 ? "user" : "assistant",
				content: `turn ${i} ${"word ".repeat(300)}`,
			})),
			{ type: "user", content: "Summarize." },
		];
		const provider = {
			completeSync: async (request: { messages: ConversationMessage[] }) => {
				tokenCounts.push(estimateTokens(request.messages));
				if (tokenCounts.length === 1) {
					throw new Error("400 maximum context length exceeded");
				}
				return "<summary>compact ok</summary>";
			},
		} as unknown as LLMProvider;

		const result = await compact(largeMsgs, provider, "model-a", { keepRecent: 4 });
		expect(tokenCounts.length).toBe(2);
		expect(tokenCounts[1]!).toBeLessThan(tokenCounts[0]!);
		expect(result.some((m) => m.type === "system" && m.content.includes("compact ok"))).toBe(true);
	});

	it("falls back through NAKATA_FALLBACK_MODELS when smallFastModel is unset", async () => {
		process.env.NAKATA_FALLBACK_MODELS = "backup-fast-1,backup-fast-2";
		const seen: string[] = [];
		const provider = scriptingProvider(
			[
				{ ok: false, error: "429 weekly usage limit reached" },
				{ ok: false, error: "503 overloaded" },
				{ ok: true, text: "<summary>ok from fallback 2</summary>" },
			],
			seen,
		);
		const out = await summarizeWithModelFallback(provider, "primary-model", "sys", messages, 4096);
		expect(out).toContain("ok from fallback 2");
		expect(seen).toEqual(["primary-model", "backup-fast-1", "backup-fast-2"]);
	});

	it("routes cross-provider NAKATA_FALLBACK_MODELS candidates past FallbackProvider pin via real HTTP seam", async () => {
		const home = mkdtempSync(join(tmpdir(), "compact-fb-"));
		tempDirs.push(home);
		process.env.NAKATA_RUNTIME_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.TEST_COMPACT_FB_OR_KEY = "sk-test-orfree";

		// Allocate a guaranteed-closed loopback port so local ollama/* entries
		// never hit a developer machine's real :11434 daemon and reliably
		// exercise ECONNREFUSED fallback advancement just like CI runners.
		const closedProbe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
		const closedPort = closedProbe.port;
		closedProbe.stop(true);
		process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${closedPort}`;

		let receivedModel = "";
		let receivedAuth = "";
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				receivedAuth = req.headers.get("authorization") ?? "";
				const body = (await req.json()) as { model?: string };
				receivedModel = body.model ?? "";
				return new Response(
					JSON.stringify({
						id: "chatcmpl-1",
						object: "chat.completion",
						choices: [{ index: 0, message: { role: "assistant", content: "cross-provider ok" }, finish_reason: "stop" }],
					}),
					{ headers: { "Content-Type": "application/json" } },
				);
			},
		});
		try {
			writeFileSync(
				join(home, "custom-providers.json"),
				JSON.stringify({
					providers: {
						"orfree-test": {
							baseUrl: `http://127.0.0.1:${server.port}/v1`,
							apiKeyEnv: "TEST_COMPACT_FB_OR_KEY",
							stripPrefix: true,
							models: ["z-ai/glm-5.3:free"],
						},
					},
				}),
			);
			resetCustomProvidersCacheForTest();
			// Exercise both an unconfigured cloud Ollama entry (skipped upfront due
			// to missing OLLAMA_API_KEY) and an unreachable local Ollama entry
			// (ECONNREFUSED against closedPort) before the healthy HTTP target.
			process.env.NAKATA_FALLBACK_MODELS =
				"ollama/deepseek-v4-pro,ollama/unconfigured-model,orfree-test/z-ai/glm-5.3:free";

			const primary: LLMProvider = {
				type: "custom",
				model: "evren-down/glm-5.3",
				async *complete() {
					yield { type: "error", error: "429 quota", retryable: false };
				},
				async completeSync() {
					throw new Error("429 quota");
				},
				async healthCheck() {
					return false;
				},
				async listModels() {
					return ["evren-down/glm-5.3"];
				},
			};
			const secondary: LLMProvider = {
				...primary,
				model: "evren-down/backup",
			};
			// Wrap in real FallbackProvider so we verify resolveCompactionAttemptProvider
			// bypasses FallbackProvider's primary-model request pin cleanly.
			const chain = withFallback([primary, secondary]);
			const out = await summarizeWithModelFallback(chain, "evren-down/glm-5.3", "sys", messages, 256);
			expect(out).toBe("cross-provider ok");
			expect(receivedModel).toBe("z-ai/glm-5.3:free");
			expect(receivedAuth).toBe("Bearer sk-test-orfree");
		} finally {
			server.stop(true);
		}
	});

	it("does not silently advance across NAKATA_FALLBACK_MODELS on non-provider logic errors", async () => {
		process.env.NAKATA_FALLBACK_MODELS = "backup-fast-1";
		const seen: string[] = [];
		const provider = scriptingProvider(
			[
				{ ok: false, error: "boom" },
				{ ok: true, text: "should-not-run" },
			],
			seen,
		);
		await expect(summarizeWithModelFallback(provider, "primary-model", "sys", messages, 4096)).rejects.toThrow(
			"boom",
		);
		expect(seen).toEqual(["primary-model"]);
	});
});
