// GLM reasoning_effort on the wire (#: GLM-5.3 family rejects "medium").
// Root cause: supportsReasoningEffort() did not list GLM models, so
// SVELKA_EFFORT and /effort never reached z.ai; every GLM request ran at
// the server default (max on GLM-5.3), which users experienced as the model
// being dramatically slower than its capability tier suggests.
// Verified live against api.z.ai 2026-08-30:
//   glm-5.3/flash: low OK, high OK, max OK, medium → 400 code 1210
//   glm-5.2 and older: low/medium/high/max all OK
// These tests pin the wire body via a patched global fetch (the OpenAI SDK
// reads globalThis.fetch at call time).

import { afterEach, describe, expect, test } from "bun:test";
import { OpenAIProvider } from "./openai.ts";

interface CapturedBody {
	model?: string;
	reasoning_effort?: string;
	[key: string]: unknown;
}

function installCapture(): CapturedBody[] {
	const captured: CapturedBody[] = [];
	const encoder = new TextEncoder();
	(globalThis as any).fetch = async (_url: any, init?: any) => {
		captured.push(JSON.parse(init?.body ?? "{}"));
		const sse = [
			'data: {"choices":[{"delta":{"content":"OK"}}]}',
			"data: [DONE]",
		].join("\n\n");
		return new Response(encoder.encode(sse), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	return captured;
}

// installCapture yamalar globalThis.fetch; geri alinmazsa ayni bun
// process'inde SONRA kosan tum test dosyalari (redteam problari dahil)
// gercek HTTP yerine konserve SSE gorur (Eyl 2026: adapter 3/4 + jail 13
// fail'leri tam boyle kirlenmisti). Her testten sonra gercek fetch'e don.
const originalFetch = globalThis.fetch;
afterEach(() => {
	(globalThis as any).fetch = originalFetch;
});

async function wireEffort(effort: string, model: string, baseUrl = "http://mock"): Promise<string | undefined> {
	const captured = installCapture();
	const provider = new OpenAIProvider({
		type: "openai",
		model,
		apiKey: "test-key",
		baseUrl,
		reasoningEffort: effort,
	} as any);
	for await (const _ev of provider.complete({
		model,
		systemPrompt: "You are a helper.",
		messages: [{ type: "user", content: "Say OK" }],
		maxTokens: 100,
		reasoningEffort: effort as any,
		signal: undefined as any,
		tools: [],
	})) {
		// drain
	}
	return captured[0]?.reasoning_effort;
}

describe("GLM reasoning_effort on the wire", () => {
	test("GLM-5.3-flash forwards low as-is", async () => {
		expect(await wireEffort("low", "glm-5.3-flash")).toBe("low");
	});

	test("GLM-5.3 family maps medium to low (z.ai rejects medium with 400)", async () => {
		expect(await wireEffort("medium", "glm-5.3-flash")).toBe("low");
		expect(await wireEffort("medium", "glm-5.3")).toBe("low");
	});

	test("GLM preserves max natively instead of flattening to high", async () => {
		expect(await wireEffort("max", "glm-5.3-flash")).toBe("max");
		expect(await wireEffort("xhigh", "glm-5.3")).toBe("max");
	});

	test("older GLMs keep medium (they accept the full tier set)", async () => {
		expect(await wireEffort("medium", "glm-5.2")).toBe("medium");
		expect(await wireEffort("medium", "glm-4.5")).toBe("medium");
	});

	test("high passes through unchanged for GLM", async () => {
		expect(await wireEffort("high", "glm-5.3-flash")).toBe("high");
	});

	// Ollama Cloud yutar "low"u (canli olcum 2026-10-21, deepseek-v4.1-flash: low →
	// 16.8k char thinking + finish=length, "none" → 0 thinking + tam cevap). Sadece
	// ollama.com; mock/yerel uc "low"u korur.
	test("Ollama Cloud maps low to none, other tiers unchanged", async () => {
		const cloud = "https://ollama.com/v1";
		expect(await wireEffort("low", "deepseek-v4.1-flash", cloud)).toBe("none");
		expect(await wireEffort("medium", "deepseek-v4.1-flash", cloud)).toBe("high");
		expect(await wireEffort("high", "deepseek-v4.1-flash", cloud)).toBe("high");
		expect(await wireEffort("max", "deepseek-v4.1-flash", cloud)).toBe("max");
		// GLM-5.3 on Ollama is the exception (measured live 2026-11-03): "none"
		// closes the separate reasoning channel WITHOUT stopping the model, so the
		// thinking streams inline in content and lands in the visible message and
		// the session record. low/high/max split cleanly, so keep a real tier.
		expect(await wireEffort("low", "glm-5.3-flash", cloud)).toBe("low");
		expect(await wireEffort("medium", "glm-5.3-flash", cloud)).toBe("low");
		expect(await wireEffort("none", "glm-5.3-flash", cloud)).toBe("low");
		expect(await wireEffort("low", "glm-5.3", cloud)).toBe("low");
		// Older GLM ids were not re-measured and keep the previous mapping.
		expect(await wireEffort("low", "glm-5.2", cloud)).toBe("none");
		expect(await wireEffort("low", "deepseek-v4.1-flash", "http://localhost:11434/v1")).toBe("low");
	});

	// Evren gateway (evren-llmapi.ssyz.org.tr) behaves like Ollama Cloud for the
	// deepseek family: live 2026-10-30, deepseek-v4.1-flash, max_tokens 512,
	// "17*23 kac?" — no param → 23 reasoning tokens, low → 37, none → 0 (3/3
	// runs, answer "391" correct in all modes). "low" buys nothing there but
	// burns hidden tokens the user pays for. GLM on that host keeps its tiers.
	test("Evren maps low to none for deepseek, local hosts and GLM keep low", async () => {
		const evren = "https://evren-llmapi.ssyz.org.tr/v1";
		expect(await wireEffort("low", "deepseek-v4.1-flash", evren)).toBe("none");
		expect(await wireEffort("high", "deepseek-v4.1-flash", evren)).toBe("high");
		expect(await wireEffort("low", "glm-5.3", evren)).toBe("low");
		expect(await wireEffort("low", "deepseek-v4.1-flash", "http://localhost:11434/v1")).toBe("low");
	});

	test("deepseek preserves max natively and maps medium to high (no medium on wire)", async () => {
		expect(await wireEffort("max", "deepseek-v4")).toBe("max");
		expect(await wireEffort("ultracode", "deepseek-v4")).toBe("max");
		expect(await wireEffort("medium", "deepseek-v4")).toBe("high");
		expect(await wireEffort("low", "deepseek-v4")).toBe("low");
	});
});
