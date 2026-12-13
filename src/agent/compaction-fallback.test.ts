import { describe, it, expect, afterEach } from "bun:test";
import { compact, estimateTokens, prepareSummaryInput, summarizeWithModelFallback } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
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

const savedOverride = process.env.SVELKA_SMALL_FAST_MODEL;
afterEach(() => {
	if (savedOverride === undefined) delete process.env.SVELKA_SMALL_FAST_MODEL;
	else process.env.SVELKA_SMALL_FAST_MODEL = savedOverride;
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
			summarizeWithModelFallback(hangingProvider, "evren/deepseek-v4.1-flash", "sys", messages, 4096, undefined, {
				timeoutMs: 40,
			}),
		).rejects.toThrow("timed out");
		expect(observedAbort).toBe(true);
		expect(seen).toEqual(["evren/deepseek-v4.1-flash"]);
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
});
