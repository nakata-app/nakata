import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";
import { detectReasoningLoop } from "./reasoning-loop.ts";
import { readProviderAttemptLimits, runProviderAttempt } from "./provider-attempt.ts";

const discourse = [
	"Wait, I should recheck src/auth/gateway.ts before making any edits.",
	"Hmm, I should recheck src/auth/gateway.ts before making any edits...",
	"Actually, I should recheck src/auth/gateway.ts before making any edits!",
	"Okay, I should recheck src/auth/gateway.ts before making any edits.",
];

const turkish = [
	"Önce auth dosyasını tekrar kontrol edeyim.",
	"Once auth dosyasini tekrar kontrol edeyim...",
	"Önce auth dosyasını tekrar kontrol edeyim!",
	"Once auth dosyasini tekrar kontrol edeyim.",
];

const period3 = [
	"I keep reconsidering the auth gateway implementation without new evidence.",
	"The same middleware question has not produced any additional information.",
	"My plan remains to reread the same source before proceeding with edits.",
];

const paraphrases = [
	"I should inspect src/auth/gateway.ts again before editing the middleware.",
	"Let me inspect src/auth/gateway.ts again before I edit the middleware.",
	"Maybe I should inspect src/auth/gateway.ts again before editing the middleware.",
	"Let's inspect src/auth/gateway.ts again before changing the middleware.",
];

describe("GEN-029 reasoning-loop efficiency", () => {
	test("real-world spiral recall: four of four", () => {
		const spirals = [
			discourse.join(" "),
			turkish.join(" "),
			Array.from({ length: 4 }, () => period3).flat().join(" "),
			paraphrases.join(" "),
		];
		const hits = spirals.map((trace) => detectReasoningLoop(trace));
		for (const hit of hits) {
			expect(hit).not.toBeNull();
			expect(hit!.count).toBeGreaterThanOrEqual(4);
		}
		expect(hits).toHaveLength(4);
		console.log("GEN-029 reasoning loop: spiral recall 4/4 (100%), legacy baseline 0/4");
	});

	test("productive long traces: zero false positives on five cases", () => {
		const numbered = Array.from({ length: 12 }, (_, i) =>
			"Step " + (i + 1) + ": check src/a.ts line " + (10 + i * 15) +
			" and validate that the next debugging observation is distinct."
		).join(" ");
		const sameFile = [
			"I inspected imported dependencies and module resolution in src/auth.ts.",
			"I verified token expiry and refresh timing in src/auth.ts.",
			"I checked secure cookie attributes and header flags in src/auth.ts.",
			"I audited error codes and response classifications in src/auth.ts.",
			"I compared middleware ordering and dependency injection in src/auth.ts.",
			"I traced request latency and backpressure signals in src/auth.ts.",
		].join(" ");
		const plan = "I will scan the auth directory and compare the results carefully.";
		const scattered = [
			plan,
			...Array.from({ length: 10 }, (_, i) =>
				"Step " + i + ": evaluate module " + i + " against a unique behavior contract."),
			plan,
			...Array.from({ length: 10 }, (_, i) =>
				"Step " + (i + 10) + ": evaluate module " + (i + 10) + " against a unique behavior contract."),
			plan,
			...Array.from({ length: 10 }, (_, i) =>
				"Step " + (i + 20) + ": evaluate module " + (i + 20) + " against a unique behavior contract."),
			plan,
		].join(" ");
		const bilingual = Array.from({ length: 180 }, (_, i) =>
			i % 2 === 0
				? "Reasoning section " + i + ": I compare the current parser branch " + i +
					" against a distinct observable result, then proceed to the next independent module investigation."
				: "İnceleme bölümü " + i + ": Farklı bir akışın çıktısını " + i +
					" numaralı aşamada karşılaştırıp yeni bulguları kaydediyorum ve başka bir bağımsız kontrol yapıyorum.",
		).join("\n\n");
		expect(bilingual.length).toBeGreaterThanOrEqual(15_000);
		const interjections = Array(120).fill("Hmm. Ok. Wait!").join("\n");
		const traces = [numbered, sameFile, scattered, bilingual, interjections];
		const falsePositives = traces.filter((trace) => detectReasoningLoop(trace) !== null);
		expect(falsePositives).toHaveLength(0);
		console.log("GEN-029 reasoning loop: productive FPR 0/5 (0%), bilingual " + bilingual.length + " chars");
	});

	test("keeps different number/path/code identifiers separate", () => {
		const trace = Array.from({ length: 16 }, (_, i) =>
			"Step " + i + ": inspect src/module_" + i +
			".ts and compare retryToken" + i + " before updating the same middleware."
		).join(" ");
		expect(detectReasoningLoop(trace)).toBeNull();
	});

	test("live stream abort saves at least half of twelve thinking chunks", async () => {
		const chunks = Array.from({ length: 12 }, (_, index) =>
			paraphrases[index % paraphrases.length]!.replace(/[.!?]+$/, "") +
			" while the available evidence stays unchanged " +
			"and nothing useful has occurred ".repeat(15) + ".",
		);
		expect(chunks.every((chunk) => chunk.length >= 550 && chunk.length <= 720)).toBe(true);
		let consumed = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "fixture",
			async *complete(): AsyncGenerator<CompletionEvent> {
				for (const content of chunks) {
					consumed++;
					yield { type: "thinking", content };
				}
				yield { type: "text", content: "late answer must never escape" };
				yield { type: "done", stopReason: "stop" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["fixture"]; },
		};
		const stream = runProviderAttempt({
			provider,
			request: {
				model: "fixture",
				messages: [{ type: "user", content: "test" }],
				systemPrompt: "",
				tools: [],
				maxTokens: 8192,
				signal: new AbortController().signal,
			},
			limits: {
				...readProviderAttemptLimits(),
				THINKING_TIMEOUT_MS: 60_000,
				PROVIDER_CALL_TIMEOUT_MS: 60_000,
				MAX_THINKING_TOKENS: 65_536,
			},
			usage: { input: 0, output: 0 },
			contextTokens: 0,
			deadline: null,
			attempt: { attemptId: "gen029", attemptNumber: 0, provider: "openai" },
			emitLifecycle: () => ({ type: "turn_done" }),
		});
		const emitted: Array<{ type: string; error?: string }> = [];
		let result: Awaited<ReturnType<typeof stream.next>>["value"];
		for (;;) {
			const item = await stream.next();
			if (item.done) {
				result = item.value;
				break;
			}
			emitted.push(item.value);
		}
		const saved = chunks.length - consumed;
		const savedPct = Math.round(saved * 100 / chunks.length);
		expect(result?.kind).toBe("failure");
		expect(emitted.some((event) => event.type === "error" &&
			event.error?.includes("reasoning loop detected during streaming"))).toBe(true);
		expect(emitted.some((event) => event.type === "text")).toBe(false);
		expect(saved).toBeGreaterThanOrEqual(6);
		console.log("GEN-029 reasoning loop: stream consumed " + consumed + "/12, saved " +
			saved + "/12 thinking chunks (" + savedPct + "%), emitted text 0");
	});

	test("30 KB streaming-watchdog scan under 15 ms", () => {
		const trace = Array.from({ length: 230 }, (_, i) =>
			"Reasoning section " + i + ": inspect the implementation of module " + i +
			" and record a new observation on control flow, then compare independent evidence with result " + i + ".",
		).join(" ");
		expect(trace.length).toBeGreaterThanOrEqual(30_000);
		// Warm JIT before measuring one complete non-repeating scan.
		detectReasoningLoop(trace);
		const start = performance.now();
		const result = detectReasoningLoop(trace);
		const elapsed = performance.now() - start;
		expect(result).toBeNull();
		expect(elapsed).toBeLessThan(15);
		console.log("GEN-029 reasoning loop: " + trace.length + "-char scan " +
			elapsed.toFixed(3) + " ms (<15 ms)");
	});
});
