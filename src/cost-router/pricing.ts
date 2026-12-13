// Provider/model → USD per 1M tokens (input/output).
// Prices verified against official API docs / OpenRouter where noted.
// Unknown models return undefined so the caller shows "N/A" instead of 0.

export interface ModelPrice {
	input: number;
	output: number;
	cacheHit?: number;
	cacheMiss?: number;
	/** Optional human label for TUI display */
	label?: string;
	/** Provider type key for lookups (deepseek, anthropic, etc.) */
	provider: string;
}

/** Full pricing table keyed by model slug (as listed in modelCatalog). */
const PRICE_TABLE: Record<string, ModelPrice | undefined> = {
	// ── DeepSeek ──────────────────────────────────────────────────────────
	"deepseek-v4-pro": {
		provider: "deepseek",
		input: 0.435,
		output: 0.9,
		label: "DeepSeek V4 Pro",
	},
	// Legacy "deepseek-v4-flash" fiyat satırı silindi (checkpoint emekli);
	// V4.1-Flash released 2026-09-10 (api-docs.deepseek.com/quick_start/pricing,
	// verified 2026-09-10). Peak rates shown; off-peak is half. Wire id on the
	// native endpoint is "deepseek-flash"; "deepseek-v4.1-flash" is Svelka's
	// catalog id for the same model. Legacy "deepseek-v4-flash" and
	// "deepseek-v4-flash-vision-exp" are served by V4.1-Flash and billed at
	// Flash price per the same docs.
	"deepseek-v4.1-flash": {
		provider: "deepseek",
		input: 0.3,
		output: 1.2,
		cacheHit: 0.006,
		cacheMiss: 0.3,
		label: "DeepSeek V4.1 Flash",
	},
	"deepseek-flash": {
		provider: "deepseek",
		input: 0.3,
		output: 1.2,
		cacheHit: 0.006,
		cacheMiss: 0.3,
		label: "DeepSeek Flash (V4.1)",
	},

	// ── Anthropic ─────────────────────────────────────────────────────────
	// claude-fable-5-1: $10/$50 per 1M, cache read $0.25 (platform.claude.com
	// docs, fable-5-1 overview, verified 2026-09-05). 1M ctx, 128K output.
	"claude-fable-5-1": {
		provider: "anthropic",
		input: 10.0,
		output: 50.0,
		cacheHit: 0.25,
		cacheMiss: 10.0,
		label: "Claude Fable 5.1",
	},
	"anthropic/claude-fable-5.1": {
		provider: "openrouter",
		input: 10.0,
		output: 50.0,
		cacheHit: 0.25,
		cacheMiss: 10.0,
		label: "Claude Fable 5.1 (OR)",
	},
	"claude-fable-5": {
		provider: "anthropic",
		input: 1.5,
		output: 7.5,
		label: "Claude Fable 5",
	},
	// Opus 5: 1M baglam, $5/$25 (claude-api referansindan dogrulandi 2026-07-25)
	"claude-opus-5": {
		provider: "anthropic",
		input: 5.0,
		output: 25.0,
		label: "Claude Opus 5",
	},
	"claude-opus-4-8": {
		provider: "anthropic",
		input: 15.0,
		output: 75.0,
		label: "Claude Opus 4",
	},
	"claude-sonnet-5": {
		provider: "anthropic",
		input: 3.0,
		output: 15.0,
		label: "Claude Sonnet 5",
	},
	"claude-sonnet-4-6": {
		provider: "anthropic",
		input: 3.0,
		output: 15.0,
		label: "Claude Sonnet 4.6",
	},
	// Haiku 5.5 direct API: $0.10/$0.50 per MTok for prompts <=100K
	// (Anthropic published October 2026). Prompts >100K cost $0.50/$2.50;
	// this static estimate is the baseline, not a billing statement.
	"claude-haiku-5-5": {
		provider: "anthropic",
		input: 0.10,
		output: 0.50,
		cacheHit: 0.01,
		cacheMiss: 0.125,
		label: "Claude Haiku 5.5 (API)",
	},
	"claude-haiku-4-5-20251001": {
		provider: "anthropic",
		input: 0.25,
		output: 1.25,
		label: "Claude Haiku 4.5",
	},

	// ── OpenAI ────────────────────────────────────────────────────────────
	"gpt-5.5-pro": {
		provider: "openai",
		input: 2.0,
		output: 10.0,
		label: "GPT-5.5 Pro",
	},
	"gpt-5.6-luna": {
		provider: "openai",
		input: 0.2,
		output: 1.2,
		cacheHit: 0.02,
		cacheMiss: 0.2,
		label: "GPT-5.6 Luna",
	},
	"gpt-5.4": {
		provider: "openai",
		input: 10.0,
		output: 30.0,
		label: "GPT-5.4",
	},
	"gpt-5.4-pro": {
		provider: "openai",
		input: 4.0,
		output: 16.0,
		label: "GPT-5.4 Pro",
	},
	"gpt-5.4-mini": {
		provider: "openai",
		input: 0.15,
		output: 0.6,
		label: "GPT-5.4 Mini",
	},
	"gpt-5.4-nano": {
		provider: "openai",
		input: 0.05,
		output: 0.2,
		label: "GPT-5.4 Nano",
	},
	"gpt-5.3-codex": {
		provider: "openai",
		input: 0.3,
		output: 1.2,
		label: "GPT-5.3",
	},

	// ── OAuth (ChatGPT) ────────────────────────────────────────────────
	"gpt-5.5": {
		provider: "oauth",
		input: 0.3,
		output: 1.2,
		label: "GPT-5.5 (OAuth)",
	},
	"gpt-5.6-sol": {
		provider: "oauth",
		input: 0.5,
		output: 2.0,
		label: "GPT-5.6 Sol (OAuth)",
	},
	"claude-code/claude-haiku-5-5": {
		provider: "oauth",
		input: 1.0,
		output: 5.0,
		label: "Claude Haiku 5.5 (OAuth)",
	},
	"claude-code/claude-fable-5-1": {
		provider: "oauth",
		input: 10.0,
		output: 50.0,
		label: "Claude Fable 5.1 (OAuth)",
	},
	"gpt-5.6-terra": {
		provider: "oauth",
		input: 1.0,
		output: 4.0,
		label: "GPT-5.6 Terra (OAuth)",
	},
	// ── Gemini ────────────────────────────────────────────────────────────
	"gemini-4-hydrogen": {
		provider: "gemini",
		input: 1.5,
		output: 7.5,
		label: "Gemini 4 Hydrogen",
	},
	// 3.x prices NOT VERIFIED: Google's pricing page was not read; the numbers
	// below are inherited from the 2.5 tier. Cost routing uses them, so if they
	// are wrong only the ordering is wrong, the call still works.
	// Update once the real price is confirmed.
	"gemini-3.7-flash": {
		provider: "gemini",
		input: 0.75,
		output: 3.75,
		label: "Gemini 3.7 Flash",
	},
	"gemini-3.6-flash": {
		provider: "gemini",
		input: 0.15,
		output: 0.6,
		label: "Gemini 3.6 Flash",
	},
	"gemini-3.5-flash": {
		provider: "gemini",
		input: 0.15,
		output: 0.6,
		label: "Gemini 3.5 Flash",
	},
	"gemini-3.5-flash-lite": {
		provider: "gemini",
		input: 0.075,
		output: 0.3,
		label: "Gemini 3.5 Flash Lite",
	},
	"gemini-3.1-flash-lite": {
		provider: "gemini",
		input: 0.075,
		output: 0.3,
		label: "Gemini 3.1 Flash Lite",
	},
	// Katalogdan (secim listesinden) dusuruldu ama fiyati KALIYOR:
	// The WhatsApp daemon still uses this as its default model
	// (src/gateway/whatsappSetup.ts), fiyat kaydi silinirse maliyet
	// yonlendirmesi o cagrilari fiyatlandiramaz.
	"gemini-2.5-flash": {
		provider: "gemini",
		input: 0.15,
		output: 0.6,
		label: "Gemini 2.5 Flash",
	},
	"gemini-2.5-pro": {
		provider: "gemini",
		input: 1.25,
		output: 5.0,
		label: "Gemini 2.5 Pro",
	},

	// ── MiniMax ───────────────────────────────────────────────────────────
	"MiniMax-M3": {
		provider: "minimax",
		input: 0.3,
		output: 0.8,
		label: "MiniMax M3",
	},
	"MiniMax-M2.7": {
		provider: "minimax",
		input: 0.2,
		output: 0.5,
		label: "MiniMax M2.7",
	},
	"MiniMax-M2": {
		provider: "minimax",
		input: 0.1,
		output: 0.3,
		label: "MiniMax M2",
	},

	// ── GLM (z.ai) ────────────────────────────────────────────────────────
	// Evren live catalog reports zero CR through 2026-11-01. Keep the
	// namespaced key so a free Evren route cannot be mistaken for an unknown
	// unpriced model by budget enforcement.
	"evren/glm-5.3": { provider: "evren", input: 0, output: 0, label: "GLM 5.3 (Evren)" },
	// Native z.ai route (api.z.ai/api/paas/v4). Figures from docs.z.ai
	// pricing table, verified 2026-10-12: GLM-5.3 $1.4 in / $4.4 out,
	// GLM-5.3-Flash $0.15 in / $0.5 out per MTok. Required so the
	// evolution-lab broker admits the route instead of BROKER_PRICE_UNKNOWN.
	"glm-5.3": { provider: "glm", input: 1.4, output: 4.4, label: "GLM 5.3 (z.ai)" },
	"glm-5.3-flash": { provider: "glm", input: 0.15, output: 0.5, label: "GLM 5.3 Flash (z.ai)" },
	"glm-5.2": { provider: "glm", input: 0.5, output: 2.0, label: "GLM 5.2" },
	"glm-5": { provider: "glm", input: 0.4, output: 1.6, label: "GLM 5" },
	"glm-4.7": { provider: "glm", input: 0.3, output: 1.2, label: "GLM 4.7" },
	"glm-4.6": { provider: "glm", input: 0.2, output: 0.8, label: "GLM 4.6" },
	"glm-4.5": { provider: "glm", input: 0.1, output: 0.4, label: "GLM 4.5" },

	// ── Experiential Labs (api.experientiallabs.ai) ───────────────────────
	// NOT free: the gateway spends a card-verified platform balance, so these
	// carry their published $/MTok prices and budget enforcement must see them.
	// Figures from the platform catalog, 2026-10-03.
	"experiential/glm-5.3-flash-abliterated": {
		provider: "experiential", input: 0.15, output: 0.5,
		label: "GLM 5.3 Flash Abliterated (Experiential)",
	},
	"experiential/glm-5.3-flash": {
		provider: "experiential", input: 0.075, output: 0.25,
		label: "GLM 5.3 Flash (Experiential)",
	},
	"experiential/glm-5.3": {
		provider: "experiential", input: 0.98, output: 3.08,
		label: "GLM 5.3 (Experiential)",
	},

	// ── Refuseless (api.refuseless.com) ────────────────────────────────────
	// Published list prices, 2026-10-31; all amounts USD per million tokens.
	"refuseless/glm-5.3-abliterated": {
		provider: "refuseless", input: 1.0, output: 2.0,
		label: "GLM 5.3 Abliterated (Refuseless)",
	},
	"refuseless/glm-5.3-flash-abliterated": {
		provider: "refuseless", input: 0.12, output: 0.5,
		label: "GLM 5.3 Flash Abliterated (Refuseless)",
	},
	"refuseless/deepseek-v4.1-flash-abliterated": {
		provider: "refuseless", input: 0.12, output: 0.45,
		label: "DeepSeek V4.1 Flash Abliterated (Refuseless)",
	},
	// Live /v1/models pricing, 2026-12-12.
	"refuseless/deepseek-v4.1-flash-abliterated-fast": {
		provider: "refuseless", input: 0.12, output: 0.45,
		label: "DeepSeek V4.1 Flash Abliterated Fast (Refuseless)",
	},
	"refuseless/kimi-k3.1-pro-abliterated": {
		provider: "refuseless", input: 1.4, output: 2.8,
		label: "Kimi K3.1 Pro Abliterated (Refuseless)",
	},
	"refuseless/qwen4-35b-abliterated": {
		provider: "refuseless", input: 0.05, output: 0.16,
		label: "Qwen4 35B Abliterated (Refuseless)",
	},

	// ── Abliteration AI (api.abliteration.ai, via refuseless route/proxy) ──
	// Real gateway prices, live-verified 2026-11-20 (abliterated-model-large-v2
	// = GLM-5.3 abliterated per Abliteration's catalog; /v1/models lists
	// input_per_m 3 / output_per_m 5). Tokenlab-proxy routes these ids.
	"refuseless/abliterated-model-large-v2": {
		provider: "refuseless", input: 3.0, output: 5.0,
		label: "Abliterated Large v2 (Abliteration AI)",
	},
	"refuseless/abliterated-model-large": {
		provider: "refuseless", input: 3.0, output: 5.0,
		label: "Abliterated Large (Abliteration AI)",
	},
	"refuseless/abliterated-model-large-flash": {
		provider: "refuseless", input: 1.0, output: 2.0,
		label: "Abliterated Large Flash (Abliteration AI)",
	},
	"refuseless/abliterated-model": {
		provider: "refuseless", input: 1.0, output: 3.0,
		label: "Abliterated Model (Abliteration AI)",
	},
	// ── NanoGPT (nano-gpt.com/api/v1, via refuseless route/tokenlab-proxy) ──
	// Live-verified 2026-12-06 via https://nano-gpt.com/api/v1/models?detailed=true
	"refuseless/nano-qwen4-unc": {
		provider: "refuseless", input: 0.1, output: 0.6,
		label: "Qwen4 35B Uncensored (NanoGPT)",
	},
	"refuseless/nano-qwen4-abl": {
		provider: "refuseless", input: 0.2, output: 1.2,
		label: "Qwen4 35B Abliterated (NanoGPT)",
	},
	"refuseless/nano-glm-abl": {
		provider: "refuseless", input: 0.242, output: 0.88,
		label: "GLM 5.3 Flash Abliterated (NanoGPT)",
	},
	"refuseless/nano-ds-abl": {
		provider: "refuseless", input: 0.297, output: 1.045,
		label: "DeepSeek V4.1 Flash Abliterated (NanoGPT)",
	},

	// ── Tencent Hy3 (OpenRouter) ──────────────────────────────────────────
	"tencent/hy3": {
		provider: "openrouter",
		input: 0.14,
		output: 0.58,
		label: "Tencent Hy3",
	},
	"tencent/hy3-preview": {
		provider: "openrouter",
		input: 0.14,
		output: 0.58,
		label: "Tencent Hy3 Preview",
	},

	// ── Evren gateway (ücretsiz; evren/glm-5.3 ile aynı desen) ─────────────
	// 2026-10-08 canlı: deepseek-v4.1-flash araç çağrısı + usage raporu var,
	// 4/4 eşzamanlı; glm-5.3 ve mimo-v2.6-pro tüm bütçeyi thinking'e harcıyor.
	"evren/deepseek-v4.1-flash": {
		provider: "evren",
		input: 0,
		output: 0,
		label: "DeepSeek V4.1 Flash (Evren)",
	},
	"evren/qwen3.8-flash-next": {
		provider: "evren",
		input: 0,
		output: 0,
		label: "Qwen 3.8 Flash Next (Evren)",
	},

	// ── Ollama Cloud (ollama.com/v1) ───────────────────────────────────────
	// Abonelik tabanlı: token başına ücret yok, plan kotası var. 0/0 kaydı
	// evolution-lab broker'ının (BROKER_PRICE_UNKNOWN) bu rotayı kabul etmesi
	// için gerekli; aynı desen nemotron :free için kullanıldı (fae29c6d).
	// Üçü de 2026-10-07'de canlı anahtarla doğrulandı: usage raporluyor.
	"ollama/deepseek-v4.1-flash": {
		provider: "ollama",
		input: 0,
		output: 0,
		label: "DeepSeek V4.1 Flash (Ollama Cloud)",
	},
	"ollama/glm-5.3": {
		provider: "ollama",
		input: 0,
		output: 0,
		label: "GLM-5.3 (Ollama Cloud)",
	},
	"ollama/kimi-k2.7-code": {
		provider: "ollama",
		input: 0,
		output: 0,
		label: "Kimi K2.7 Code (Ollama Cloud)",
	},

	// ── OpenRouter ────────────────────────────────────────────────────────
	"nvidia/nemotron-3-ultra-550b-a55b:free": {
		provider: "openrouter",
		input: 0,
		output: 0,
		label: "Nemotron 3 (Free)",
	},
	"thinkingmachines/inkling": {
		provider: "openrouter",
		input: 1.0,
		output: 4.0,
		label: "Inkling (OR)",
	},
	"poolside/laguna-s-2.1:free": {
		provider: "openrouter",
		input: 0,
		output: 0,
		label: "Laguna S 2.1 (Free)",
	},

	// ── Moonshot ──────────────────────────────────────────────────────────
	// kimi-k3 weights not yet open (27 Tem 2026); pricing TBD.
	"kimi-k3": {
		provider: "moonshot",
		input: 0.5,
		output: 2.0,
		label: "Kimi K3",
	},

	// ── xAI (Zenith wire / kie.ai resale) ────────────────────────────────
	// $2.00 / $6.00 per 1M is xAI's own published Grok 4.5 rate (verified live
	// 2026-07-24 via web search cross-checked against a prior research fetch
	// saved in this project's session logs). kie.ai bills this route in
	// per-call "credits" (~$0.005/credit per kie.ai's public docs, not
	// independently confirmed) rather than exposing a flat $/token rate, so
	// this entry is the xAI list price, not a confirmed kie.ai resale price.
	// Better than the previous state (no entry -> displayed as free).
	"grok-4-5": {
		provider: "zenith",
		input: 2.0,
		output: 6.0,
		label: "Grok 4.5 (Zenith)",
	},

	// Real xAI endpoint (api.x.ai), separate from the kie.ai resale above.
	// List prices read from xAI's model page 2026-07-25.
	"grok-4.5": {
		provider: "xai",
		input: 2.0,
		output: 6.0,
		label: "Grok 4.5",
	},
	"grok-4.3": {
		provider: "xai",
		input: 1.25,
		output: 2.5,
		label: "Grok 4.3",
	},
	"grok-build-0.1": {
		provider: "xai",
		input: 1.0,
		output: 2.0,
		label: "Grok Build 0.1",
	},

	// ── NVIDIA NIM ────────────────────────────────────────────────────────
	// NIM free tier is rate-limited; exact prices depend on the NIM subscription.
	"mistralai/ministral-14b-instruct-2512": {
		provider: "nvidia",
		input: 0.1,
		output: 0.3,
		label: "Ministral 14B",
	},
	"mistralai/mistral-medium-3.5-128b": {
		provider: "nvidia",
		input: 0.2,
		output: 0.6,
		label: "Mistral 3.5 Medium",
	},
	"mistralai/mistral-large-3-675b-instruct-2512": {
		provider: "nvidia",
		input: 1.0,
		output: 3.0,
		label: "Mistral Large 3",
	},
	"qwen/qwen3.5-122b-a10b": {
		provider: "nvidia",
		input: 0.4,
		output: 1.2,
		label: "Qwen 3.5",
	},
	"z-ai/glm-5.2": {
		provider: "nvidia",
		input: 0.5,
		output: 2.0,
		label: "GLM 5.2 (NIM)",
	},
	"moonshotai/kimi-k2.6": {
		provider: "nvidia",
		input: 0.5,
		output: 2.0,
		label: "Kimi K2.6 (NIM)",
	},
	"minimaxai/minimax-m3": {
		provider: "nvidia",
		input: 0.3,
		output: 0.8,
		label: "MiniMax M3 (NIM)",
	},
	"deepseek-ai/deepseek-v4-pro": {
		provider: "nvidia",
		input: 0.44,
		output: 0.9,
		label: "DeepSeek V4 Pro (NIM)",
	},
} as const;

export function lookupModelPrice(
	model: string,
	providerType?: string,
): ModelPrice | undefined {
	const exact = PRICE_TABLE[model];
	if (exact) return exact;
	// Fallback: try provider-prefixed lookup (e.g. "deepseek/deepseek-v4-pro")
	if (providerType) {
		const prefixed = PRICE_TABLE[`${providerType}/${model}`];
		if (prefixed) return prefixed;
	}
	return undefined;
}

/** Estimate cost for one provider call. Returns USD. */
export function estimateModelCost(
	model: string,
	inputTokens: number,
	outputTokens: number,
	providerType?: string,
	cacheHitTokens = 0,
	cacheMissTokens = 0,
): number {
	const price = lookupModelPrice(model, providerType);
	if (!price) return 0;
	const hit = Math.max(0, Math.min(inputTokens, cacheHitTokens));
	const miss = Math.max(0, Math.min(inputTokens - hit, cacheMissTokens));
	const uncached = Math.max(0, inputTokens - hit - miss);
	const inputCost =
		(hit / 1_000_000) * (price.cacheHit ?? price.input) +
		((miss + uncached) / 1_000_000) * (price.cacheMiss ?? price.input);
	return inputCost + (outputTokens / 1_000_000) * price.output;
}

/** Format USD cost for display. */
export function formatCost(usd: number): string {
	if (usd <= 0) return "free";
	if (usd < 0.001) return "<$0.001";
	return `$${usd.toFixed(usd < 0.01 ? 4 : usd < 0.1 ? 3 : 2)}`;
}

/** Format token count for display. */
export function formatTokens(n: number): string {
	if (n < 1_000) return `${n}`;
	if (n < 1_000_000) return `${(n / 1_000).toFixed(1)}K`;
	return `${(n / 1_000_000).toFixed(2)}M`;
}

/**
 * Tier labels for /model picker filtering.
 * "cheap" = under $1/M output, "mid" = $1-10/M, "premium" = over $10/M.
 */
export function modelTier(
	price: ModelPrice | undefined,
): "free" | "cheap" | "mid" | "premium" {
	if (!price) return "mid";
	const outPerM = price.output;
	if (outPerM === 0) return "free";
	if (outPerM < 1) return "cheap";
	if (outPerM <= 10) return "mid";
	return "premium";
}
