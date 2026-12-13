// Curated model identities and routing policy. No SDK, credentials, or filesystem.
import type { ProviderType } from "../types/core.ts";

// NVIDIA NIM model ids (also consulted by detectProviderType, so declared
// before it). Verified live against this machine's NIM key on 2026-06-28 and
// 2026-07-04; deepseek-ai/deepseek-v4-pro re-added 2026-07-18 after a
// live 200-OK probe proved the NIM route is reachable from this host.
const NVIDIA_MODELS = [
	"mistralai/ministral-14b-instruct-2512",
	"mistralai/mistral-medium-3.5-128b",
	"mistralai/mistral-large-3-675b-instruct-2512",
	"qwen/qwen3.5-122b-a10b",
	"z-ai/glm-5.2",
	"moonshotai/kimi-k2.6",
	// Kimi K3 (açık-ağırlık 2026-07-28, 1M ctx). Bu makinenin NIM anahtarıyla
	// chat probe 200 OK 2026-08-30 ("OK" + usage); NIM /models listesinde.
	"moonshotai/kimi-k3",
	"minimaxai/minimax-m3",
	"deepseek-ai/deepseek-v4-pro",
	"google/gemma-4-31b-it",
	// Nemotron 3.5 Lightning is an NVIDIA model (30B MoE, 3B active). It is ALSO
	// hosted on Ollama Cloud as "ollama/nemotron-3.5-lightning" (OLLAMA_MODELS),
	// but that Ollama listing does NOT make Ollama its canonical provider: the
	// vendor is NVIDIA and NVIDIA NIM serves it natively. This is the NVIDIA NIM
	// deployment, routed via integrate.api.nvidia.com + NVIDIA_API_KEY. Both
	// deployments legitimately coexist; selecting this one must NOT touch Ollama.
	// The id is the official NVIDIA Build / NIM model id (the "-30b-a3b" suffix
	// names the 30B-total / 3B-active MoE size), NOT a shortened alias. A legacy
	// "nvidia/nemotron-3.5-lightning" id is migrated to this one (see MODEL_ALIASES).
	"nvidia/nemotron-3.5-lightning-30b-a3b",
];

/** Detect provider type from a model name. */
export function detectProviderType(model: string): ProviderType {
	const lower = model.toLowerCase();
	if (lower.startsWith("claude-code/")) return "oauth";
	// OpenRouter's curated exact-match list MUST be checked before any prefix
	// heuristic below: OpenRouter slugs are "vendor/model" and can legitimately
	// start with another provider's own namespace (e.g. "nvidia/nemotron-3-
	// ultra-550b-a55b:free" is an OpenRouter route, not NVIDIA NIM, but the
	// "nvidia/" prefix check further down would have claimed it first — a real
	// bug hit 2026-07-22 when that model replaced the old tencent/hy3:free
	// entry: it silently misrouted to NVIDIA NIM (wrong base URL/API key) in
	// both the actual provider config AND the model-picker's group label).
	if (OPENROUTER_MODELS.some((m) => m.toLowerCase() === lower))
		return "openrouter";
	// OrcaRouter exact-match, same pattern as OpenRouter: slugs overlap vendors
	// (e.g. "deepseek/deepseek-v4.1-flash-free", "tencent/hy4-preview-free"),
	// so they MUST be checked before prefix heuristics below.
	if (ORCAROUTER_MODELS.some((m) => m.toLowerCase() === lower))
		return "orcarouter";
	// Zenith exact-match, same pattern as OpenRouter above: these model ids
	// (e.g. "grok-4-5") don't share a distinctive prefix with any other
	// provider, so they're listed explicitly rather than prefix-detected.
	if (ZENITH_MODELS.some((m) => m.toLowerCase() === lower)) return "zenith";
	if (XAI_MODELS.some((m) => m.toLowerCase() === lower)) return "xai";
	// NVIDIA NIM namespaces models as "vendor/model" (e.g. "deepseek-ai/...").
	// This must precede the bare "deepseek-" check below, otherwise NIM-hosted
	// DeepSeek ids mis-route to the native DeepSeek endpoint.
	if (
		lower.startsWith("nvidia/") ||
		NVIDIA_MODELS.some((m) => m.toLowerCase() === lower)
	)
		return "nvidia";
	// The evren gateway namespaces every id as "evren/<model>". Route the WHOLE
	// namespace, not an exact list: the gateway's own /models is the source of
	// truth for what exists (dots-ocr, deepseek-v4-flash, glm-5.3, ...), and a
	// curated list lags it. Before this, an id missing from the list (for example
	// "evren/deepseek-v4", or a dated variant) fell through to "custom", i.e. the
	// OpenAI SDK default base URL with OPENAI_API_KEY — so the request never
	// reached evren at all, failed cleanly, and the operator saw ANOTHER
	// provider's error (live 2026-09-22: an "evren 429" that was really an Ollama
	// fallback after a silently misrouted evren id). An id evren does not serve
	// must now fail as evren's own 404 ("model bulunamadı" + suggested_models).
	if (lower.startsWith("evren/")) return "evren";
	// Experiential namespaces the same way ("experiential/<model>"), so it must
	// be checked before the bare "glm-" rule below or every id here would
	// mis-route to z.ai.
	if (lower.startsWith("experiential/")) return "experiential";
	// Refuseless namespaces the same way ("refuseless/<model>").
	if (lower.startsWith("refuseless/")) return "refuseless";
	if (lower.startsWith("deepseek-") || lower.startsWith("deepseek.")) return "deepseek";
	// gpt-5.6-luna: zhrcs'te OPENAI_API_KEY var, OpenAI API uzerinden.
	if (lower === "gpt-5.6-luna") return "openai";
	// ChatGPT OAuth (abonelik, API key yok): gpt-5.5 + gpt-5.6 ailesi.
	// Harici CLI gpt-5.6-sol'u canli kabul etti (2026-07-12); sol/terra
	// luna haric diger kardesler.
	if (lower === "gpt-5.5" || lower.startsWith("gpt-5.6-")) return "oauth";
	if (
		lower.startsWith("gpt-") ||
		lower.startsWith("o1") ||
		lower.startsWith("o3")
	)
		return "openai";
	if (lower === "minimax" || lower.startsWith("minimax-")) return "minimax";
	// Anthropic Messages wire: the Opus/Sonnet/Haiku family.
	if (
		lower.startsWith("claude-") ||
		lower.startsWith("opus") ||
		lower.startsWith("sonnet") ||
		lower.startsWith("haiku")
	)
		return "anthropic";
	// GLM (z.ai / Zhipu) is OpenAI-compatible; the OpenAIProvider drives it.
	if (lower.startsWith("glm-")) return "glm";
	// Cloudflare Workers AI (OpenAI-compatible). Ids are namespaced as
	// "@cf/vendor/model"; account id + token live in env. No model is wired in the
	// catalog today, but the route stays generic for any future "@cf/…" id.
	if (lower.startsWith("@cf/")) return "cloudflare";
	// Further OpenAI-compatible providers (all served by OpenAIProvider).
	if (lower.startsWith("gemini-")) return "gemini";
	// Ollama Cloud is namespaced "ollama/<model>" and MUST be checked before the
	// "kimi-" moonshot rule below, otherwise "ollama/kimi-k3" would mis-route to
	// the native Moonshot endpoint (wrong base URL + key).
	if (
		lower.startsWith("ollama/") ||
		OLLAMA_MODELS.some((m) => m.toLowerCase() === lower)
	)
		return "ollama";
	if (lower.startsWith("moonshot-") || lower.startsWith("kimi-"))
		return "moonshot";
	if (lower.startsWith("groq/")) return "groq";
	// AMD Token Lab (ucretsiz kuyruk) — OpenAI-uyumlu; ids "tokenlab/<model>".
	if (lower.startsWith("tokenlab/")) return "tokenlab";
	return "custom";
}

/**
 * Provider-owned id namespaces: an id written `<namespace>/<model>` names the
 * deployment's vendor itself. `@cf/` is Cloudflare's, `nvidia/` is NVIDIA NIM's
 * (an OpenRouter slug never matches one of these: its first segment is the MODEL
 * VENDOR, e.g. `inclusionai/...`, not a Svelka provider).
 */
const PROVIDER_NAMESPACES: ReadonlyArray<readonly [string, ProviderType]> = [
	["evren/", "evren"],
	["experiential/", "experiential"],
	["refuseless/", "refuseless"],
	["ollama/", "ollama"],
	["nvidia/", "nvidia"],
	["groq/", "groq"],
	["tokenlab/", "tokenlab"],
	["@cf/", "cloudflare"],
];

/**
 * True when the model id itself names its provider (`evren/deepseek-v4-flash`,
 * `ollama/glm-5.2`, `nvidia/nemotron-...`).
 *
 * Such an id is an explicit vendor choice in the same sense as picking the
 * deployment in the model picker, so the cross-provider fallback guard must
 * treat it as explicit. Without this, a persisted/defaulted `evren/<model>`
 * primary was silently backed by SVELKA_FALLBACK_MODELS and surfaced the
 * FALLBACK provider's error (live 2026-09-22: an "evren 429" that was really an
 * Ollama account limit). Same-provider failover is unaffected: the guard only
 * drops legs whose provider differs from the named one.
 */
export function namesProviderNamespace(model: string): boolean {
	const lower = model.toLowerCase();
	return PROVIDER_NAMESPACES.some(
		([prefix, type]) => lower.startsWith(prefix) && detectProviderType(model) === type,
	);
}

/**
 * Deterministic model-id migrations. Keys are EXACT legacy ids; values are the
 * current canonical deployment id. Exact-match only — a broad prefix rule could
 * migrate an unrelated id. Critically, the NVIDIA legacy alias must NEVER catch
 * the Ollama deployment: "ollama/nemotron-3.5-lightning" is a different, valid
 * deployment and is absent here, so it always resolves to Ollama unchanged.
 */
const MODEL_ALIASES: Record<string, string> = {
	"nvidia/google/gemma-4-31b-it": "google/gemma-4-31b-it",
	// The first NVIDIA Nemotron NIM id shipped without the official "-30b-a3b"
	// size suffix. Any session/config persisted in that short window is migrated
	// to the official NVIDIA Build / NIM model id. Provider stays nvidia.
	"nvidia/nemotron-3.5-lightning": "nvidia/nemotron-3.5-lightning-30b-a3b",
	// The legacy "deepseek-v4-flash" checkpoint was removed upstream; its
	// successor is deepseek-v4.1-flash (the current flash each provider carries).
	// Removing the id from the catalog without this migration stranded sessions
	// pinned to it (no route -> 404/fallback, reasoning lost). Keep evren's pin on
	// the free evren gateway; the bare id migrates on the direct DeepSeek route.
	"evren/deepseek-v4-flash": "evren/deepseek-v4.1-flash",
	"deepseek-v4-flash": "deepseek-v4.1-flash",
	// Withdrawn from OpenRouter 2026-10 (absent from /api/v1/models); each moves
	// to its family's current id.
	"inclusionai/ling-3.0-flash-fin:free": "inclusionai/ling-3.1-flash",
	"qwen/qwen3.8-max": "qwen/qwen3.8-max-0902",
	// Mistral Large 4 replaced 3 as the flagship on Ollama Cloud.
	"ollama/mistral-large-3": "ollama/mistral-large-4",
};

/** Map a possibly-legacy model id to its current canonical id (exact-match
 * migration). Unknown ids pass through unchanged. Pure + exported so every
 * surface (picker, restore, headless) migrates identically. */
export function canonicalModelId(model: string): string {
	return MODEL_ALIASES[model] ?? model;
}

// ── Unified model catalog (what the /model picker lists across providers) ──
// Only models whose route is real are listed. DeepSeek + MiniMax are live-verified
// on this machine (keys present). Anthropic models are wired but inert until
// ANTHROPIC_API_KEY (or a gateway) is configured: selecting one
// still routes correctly, it just errors at call time without a key, which is
// honest rather than hiding the entry.
const DEEPSEEK_MODELS = [
	"deepseek-v4-pro",
	"deepseek-v4.1-flash",
	// V4.1-Flash released 2026-09-10; legacy "deepseek-v4-flash" checkpoint
	// removed from catalog + routes (en güncel sürüm politikası, 2026-10-31).
	// Vision-Exp stays: vision-capable sibling, not a dated checkpoint.
	"deepseek-v4-flash-vision-exp",
];

const OAUTH_MODELS = ["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "claude-code/claude-fable-5-1", "claude-code/claude-haiku-5-5"];

function oauthModels(env: NodeJS.ProcessEnv = process.env): string[] {
	return env.SVELKA_DEV === "1" ? OAUTH_MODELS : [];
}

// OpenAI GPT models released in the last ~6 months (2026-01..2026-07), ids
// verified against developers.openai.com/api/docs/models/all on 2026-07-11.
// gpt-5.5 is excluded: it routes to the "oauth" type (see detectProviderType),
// not "openai". gpt-5.2 and earlier are older than 6 months, so dropped.
// Ordered strongest-first; the nano/mini tiers are the cheap ones.
// gpt-5.6-luna: zhrcs'te OPENAI_API_KEY ile OpenAI API uzerinden.
// gpt-5.6-sol/terra ChatGPT OAuth'ta kaldi.
const OPENAI_MODELS = [
	"gpt-5.6-luna",
	"gpt-5.5-pro",
	"gpt-5.4",
	"gpt-5.4-pro",
	"gpt-5.4-mini",
	"gpt-5.4-nano",
	"gpt-5.3-codex",
];

// Only ids the Anthropic-compatible endpoint still serves. Probed live on
// 2026-10-31 against https://api.minimax.io/anthropic: MiniMax-M2, MiniMax-M2.5,
// MiniMax-M2.7 and MiniMax-M2.7-highspeed answer 404 not_found_error ("is no
// longer available") even though /v1/models still lists them, so offering them in
// the picker only guaranteed a failure after selection. M3 and M3.1-Flash pass
// model resolution (they stop at 402 insufficient balance, an account state).
const MINIMAX_MODELS = ["MiniMax-M3.1-Flash", "MiniMax-M3"];

const ANTHROPIC_MODELS = [
	// claude-fable-5-1: released 2026-09-01 (id from platform.claude.com docs,
	// 1M ctx / 128K output / $10-$50 MTok, Jun 2026 cutoff, adaptive thinking).
	"claude-fable-5-1",
	"claude-fable-5",
	// claude-opus-5-5 / claude-sonnet-5-5: the current Claude 5.5 family bumps
	// (Opus 5.5 2026-09-22, Sonnet 5.5 2026-09-28). Ids are the canonical
	// hyphenated Anthropic Messages ids; existence cross-checked against
	// OpenRouter's live /models (anthropic/claude-opus-5.5, anthropic/
	// claude-sonnet-5.5) on 2026-10-30. Direct-key probe was inconclusive (this
	// machine's ANTHROPIC key is usage-capped and returns the same account-level
	// 400 for every id, including the known-good claude-opus-5), so these are
	// wired docs-first exactly like claude-fable-5-1 above — honest but inert
	// until the key has headroom.
	"claude-opus-5-5",
	"claude-opus-5",
	"claude-opus-4-8",
	"claude-sonnet-5-5",
	"claude-sonnet-5",
	"claude-sonnet-4-6",
	"claude-haiku-5-5", // Direct Anthropic API; separate from claude-code/ OAuth.
	"claude-haiku-4-5-20251001",
];

// z.ai GLM (OpenAI-compatible). Ids verified against z.ai's published catalog
// (docs.z.ai pricing + OpenRouter z-ai slugs, 2026-06-20); inert until
// ZAI_API_KEY is set, the route is otherwise ready.
// GLM is served live via NVIDIA NIM as "z-ai/glm-5.2" (see NVIDIA_MODELS)
// rather than the inert z.ai route, so it is listed once under the provider
// that actually has a key.
const GLM_MODELS = ["glm-5.3-flash", "glm-5.3", "glm-5.2", "glm-5", "glm-4.7", "glm-4.6", "glm-4.5"];

// Experiential Labs gateway (api.experientiallabs.ai, OpenAI-compatible).
// Ids live-verified against this machine's EXPL_API_KEY on 2026-10-03; each
// returned a real Turkish answer through /v1/chat/completions. The gateway
// namespaces catalog ids as "experiential/<model>" exactly like evren, and like
// evren it serves them under the BARE id, so the namespace is stripped before
// the request (see openAICompatibleWireModel). All three are pay-as-you-go:
// the platform spends the credited balance, so they are priced for real in
// cost-router/pricing.ts rather than listed as free.
const EXPERIENTIAL_MODELS = [
	"experiential/glm-5.3-flash-abliterated", // $0.15/$0.50 per MTok, catalog "Promotional"
	"experiential/glm-5.3-flash", // $0.075/$0.25 per MTok, cheapest GLM 5.3 tier
	"experiential/glm-5.3", // $0.98/$3.08 per MTok (30% off list)
];

// Refuseless / Abliteration AI compatible gateway namespaces.
// Use REFUSELESS_BASE_URL / REFUSELESS_API_KEY to configure an OpenAI-compatible
// endpoint (local proxy or remote provider).
const REFUSELESS_MODELS = [
	"refuseless/glm-5.3-abliterated",
	"refuseless/glm-5.3-flash-abliterated",
	"refuseless/deepseek-v4.1-flash-abliterated",
	// 2026-12-12: api.refuseless.com /v1/models uzerinden canli dogrulandi
	// (abliterated:true + chat 200 OK). Uc abliterated varyant daha.
	"refuseless/deepseek-v4.1-flash-abliterated-fast",
	"refuseless/kimi-k3.1-pro-abliterated",
	"refuseless/qwen4-35b-abliterated",
	// 2026-12-12: /v1/models + chat 200 OK (content "4") canli dogrulandi.
	// Served by the same tokenlab-proxy; unc = uncensored (abliterated:true
	// bayragi yok, nano-* ailesi).
	"refuseless/nano-qwen4-unc",
	"refuseless/nano-qwen4-abl",
	"refuseless/nano-glm-abl",
	"refuseless/nano-ds-abl",
	"refuseless/abliterated-model-large-v2",
	"refuseless/abliterated-model-large-flash",
	"refuseless/abliterated-model-large",
	"refuseless/abliterated-model",
];

// NVIDIA NIM (OpenAI-compatible, integrate.api.nvidia.com). All ids verified
// live against this machine's NIM key on 2026-06-28 and 2026-07-04: each returned
// working Python (two_sum) and clean Turkish. Latencies: mistral/glm ~1-2s,
// qwen ~29s (slow but correct).
// z-ai/glm-5.1 was DROPPED 2026-07-04: NIM removed it from the catalog, so the
// wired id returned 410 Gone on every call. Replaced by z-ai/glm-5.2 and added
// moonshotai/kimi-k2.6 and minimaxai/minimax-m3; all verified live 2026-07-04.
// Dropped after the same run: the two meta/llama ids (replaced by stronger mistral
// coders); deepseek-ai/deepseek-v4-{pro,flash} (NIM route times out >120s, and
// svelka already routes these natively via DEEPSEEK_MODELS); openai/gpt-oss-120b
// (reasoning model returns content=null when the token budget is short, a silent
// failure footgun); ibm/granite-* (404, not provisioned on this account).
// Free NIM tier is rate-limited, suited to dev/fallback rather than heavy prod.
// minimaxai/minimax-m3 verified live 2026-07-03: 15s completion + working
// tool_calls (finish_reason=tool_calls, valid JSON arguments). Same run retested
// and rejected: minimaxai/minimax-m2.7 and deepseek-ai/deepseek-v4-flash both
// time out at 120s (twice each), matching the 2026-06-28 deepseek finding.

// Gemini (OpenAI-compatible surface, generativelanguage.googleapis.com). Free
// tier works with GEMINI_API_KEY; flash live-verified 2026-07-07 in the TUI
// (goal-proof run). Rate limits are tight and errors often come back with an
// empty body, so these suit dev/fallback, not heavy prod.
// 2026-07-25: katalogdaki gemini-2.5-flash iki nesil geride kalmisti.
// Google'in canli model listesi cekildi, adaylara gercek generateContent
// istegi atildi, sadece CALISANLAR wire edildi (parantezde olculen gecikme).
// gemini-2.5-flash silindi; 2.5-pro KALDI cunku 3.x pro'lar (gemini-3.1-pro-preview,
// gemini-pro-latest) gives a 429 quota on the free tier, so it could not be verified.
const GEMINI_MODELS = [
	// gemini-4-hydrogen: AI Studio free tier available; paid $1.50/$7.50 per 1M,
	// 1M ctx, vision/tools/search grounding, thinking_level low..xhigh.
	"gemini-4-hydrogen",
	// gemini-3.8-flash: released 2026-09-02 (Google blog + DeepMind model card),
	// most intelligent Flash yet; third Flash in six weeks. 1M ctx, March 2026 cutoff.
	"gemini-3.8-flash",
	"gemini-3.7-flash", // resmi stable model id, Google Gemini API
	"gemini-3.6-flash", // 1.5s, en yeni kararli flash
	"gemini-3.5-flash", // 7.5s, belirgin yavas
	"gemini-3.5-flash-lite", // 0.54s, en hizlisi
	"gemini-3.1-flash-lite", // 0.53s
	"gemini-2.5-pro", // tek dogrulanabilen pro
];

// OpenRouter (openrouter.ai/api/v1, OpenAI-compatible). OpenRouter slugs are
// "vendor/model" and overlap every vendor, so they are NOT prefix-detected
// (see detectProviderType). Instead each id is listed here explicitly and
// exact-matched to the openrouter route (same pattern as NVIDIA_MODELS).
// tencent/hy3:free retired 2026-07-22 (free tier pulled from OpenRouter,
// only paid tencent/hy3 and tencent/hy3-preview remain now). Replaced with
// nvidia/nemotron-3-ultra-550b-a55b:free, live-verified 2026-07-22 (1M ctx,
// largest currently-free model on OpenRouter's live model list).
// DeepSeek V4 Flash route, verified against OpenRouter's official /models API
// on 2026-08-01. Lists at $0.14/$0.28 per 1M. Coexists with the native
// direct-route "deepseek-v4-flash" id in the picker.
const OPENROUTER_MODELS = [
	"nvidia/nemotron-3-ultra-550b-a55b:free",
	// Inclusion AI Ling 3.0 Flash Fin (124B MoE, ~5.1B aktif, 1M ctx).
	// Ücretsiz (free) varyant — OpenRouter /models API'den doğrulandı
	// 2026-08-31. pricing: input $0, output $0 per 1M token.
	"inclusionai/ling-3.1-flash", // 2026-10-02, 1M ctx; the free 3.0 Flash Fin was withdrawn
	// DeepSeek V4.1 Flash (10 Eylül 2026). OpenRouter'da canlı,
	// pricing: input $0.15 / output $0.60 per 1M token (off-peak).
	// V4 Pro'dan iyileştirilmiş, daha hızlı ve daha ucuz.
	"deepseek/deepseek-v4.1-flash",
	// Thinking Machines Lab Inkling (15 Tem 2026, 975B MoE / 41B aktif, 1M ctx,
	// multimodal). Slug openrouter.ai/thinkingmachines/inkling'den dogrulandi
	// 2026-07-20.
	"thinkingmachines/inkling",
	// Poolside Laguna S 2.1 (OpenRouter free tier). 118B total / 8B aktif,
	// 262K ctx, optimized for agentic coding. Slug verified against OpenRouter
	// 2026-07-26.
	"poolside/laguna-s-2.1:free",
	// Inkling-small (30 Tem 2026). Slug OpenRouter canlı /models API'den
	// doğrulandı 2026-08-30. :free varyantı yalnız agentic harness'lara açık
	// (curl probe 403 "only available on agentic harnesses"); bare paid id
	// listeye alındı.
	"thinkingmachines/inkling-small",
	// Son 3 ayın (Haziran-Ağustos 2026) frontier çıkışları. Slug'lar ve çıkış
	// tarihleri OpenRouter /models API "created" damgasından doğrulandı
	// 2026-08-30. Paid slug'ların chat probe'u bu hesapta kredi bittiği için
	// engellendi ("Insufficient credits"); id'ler canlı /models listesinden teyitli.
	"openai/gpt-5.6-luna-pro", // 2026-07-09, 1.05M ctx
	"openai/gpt-5.6-sol-pro", // 2026-07-09, 1.05M ctx
	"openai/gpt-5.6-terra-pro", // 2026-07-09, 1.05M ctx
	"qwen/qwen3.8-max-0902", // 2026-09-04, 1M ctx, Alibaba frontier flagship (dated 3.8 Max)
	"qwen/qwen3.8-2.4t-a95b", // 2026-08-12, 1M ctx, açık-ağırlık flagship
	"meta/muse-spark-1.1", // 2026-07-16, 1M ctx
	"meta/muse-spark-1.2", // 2026-08-05, 1M ctx; hesapta 18+ yaş onayı istiyor
	"x-ai/grok-4.6", // 2026-08-12, 500K ctx, xAI güncel flagship
	// Ağustos-Eylül 2026 frontier çıkışları, OpenRouter canlı /models API'den
	// doğrulandı 2026-09-02 (424 model, id + created damgası + context_length).
	"anthropic/claude-fable-5.1", // 2026-09-01, 1M ctx, Anthropic agentic flagship
	"meta/muse-spark-1.3", // 2026-09-02, 1M ctx, Meta coding flagship
	"meta/muse-spark-1.3-contributor", // 2026-09-02, 1M ctx (contributor tier)
	"google/gemini-3.8-flash", // 2026-09-02, 1M ctx, en yeni Flash
	// 2026-10-30 frontier: OpenRouter canlı /models API'den doğrulandı (456
	// model; her biri slug + ":batch" varyantıyla listede). Bu hesapta
	// OPENROUTER_API_KEY var, yani seçilince gerçekten kullanılabilir — ve
	// native rotası bu makinede key'siz (openai/xai) ya da kota/askı yüzünden
	// doğrulanamayan (gemini-4, kimi-k3.1) frontier'lara keyli tek giriş budur.
	"anthropic/claude-opus-5.5", // 2026-09-22, Anthropic güncel amiral
	"anthropic/claude-sonnet-5.5", // 2026-09-28
	"openai/gpt-6.1-terra", // GPT-6.1 ailesi (native openai key yok)
	"openai/gpt-6.1-sol",
	"google/gemini-4-argon", // Gemini 4 (native free-tier 429, burada canlı)
	"x-ai/grok-4.7", // xAI güncel amiral (native xai key yok)
	"moonshotai/kimi-k3.1-pro", // Moonshot (native hesap askıda, burada canlı)
];

// OrcaRouter (api.orcarouter.ai/v1, OpenAI-compatible). OrcaRouter slugs are
// "vendor/model" and overlap vendors, so they are exact-matched like OpenRouter.
// Free models verified live on 2026-10-31 against /v1/models.
const ORCAROUTER_MODELS = [
	// DeepSeek V4.1 Flash Free (10 Sep 2026, 552B backbone, 1M ctx, native vision).
	// Free tier: 10 RPM / 50 RPD (paid tier unlocks 50+ RPM).
	"deepseek/deepseek-v4.1-flash-free",
	// DeepSeek V4 Flash Free (older checkpoint, 1M ctx).
	"deepseek/deepseek-v4-flash-free",
	// Tencent Hy4 Preview Free (780B MoE, 262K ctx, strong coding/grounding).
	// Free tier: 50 RPM / 250 RPD (paid tier unlocks 100 RPM / 4000 RPD).
	"tencent/hy4-preview-free",
	// Tencent Hy3 Free (MoE, 262K ctx).
	"tencent/hy3-free",
	// Z.ai GLM 5.3 Flash Free (MoE, 1M ctx).
	"z-ai/glm-5.3-flash-free",
	// OrcaRouter verification model (internal).
	"orca/orcaverify-text1.0-free",
];

/** First curated OpenRouter ":free" model, offered when a paid route hits 402. */
export function freeOpenRouterModel(): string | undefined {
	return OPENROUTER_MODELS.find((m) => m.endsWith(":free"));
}

/** First curated OrcaRouter "-free" model, offered when a paid route hits 402. */
export function freeOrcaRouterModel(): string | undefined {
	return ORCAROUTER_MODELS.find((m) => m.endsWith("-free"));
}

// Moonshot-native ids (api.moonshot.ai). The "kimi-" prefix already routes to
// moonshot in detectProviderType; this list is only for the picker catalog.
// kimi-k3 (16 Jul 2026, 2.8T MoE, 1M ctx) id verified from the
// platform.kimi.ai quickstart on 2026-07-20; weights open on 27 Jul 2026.
const MOONSHOT_MODELS = ["kimi-k3"];

// Ollama Cloud (https://ollama.com/v1, OpenAI-compatible wire, OLLAMA_API_KEY).
// Kimi K3 was released as OPEN WEIGHTS on 2026-07-28 and Ollama hosts it, so a
// paid Ollama Cloud plan can run it WITHOUT a Moonshot-native key. Ids are
// namespaced "ollama/<model>" so the picker/detectProviderType can tell an
// Ollama route apart from the native "kimi-k3" (which routes to moonshot,
// api.moonshot.ai). The "ollama/" prefix is stripped in resolveProviderConfig
// before the id reaches the Ollama endpoint, which expects the bare model name.
// NOTE: the exact bare id Ollama serves (kimi-k3 vs kimi-k3:latest vs another
// tag) is confirmed live against /v1/models with the user's key before this is
// treated as verified; until then the route is wired but unproven.
// All ids are LIVE-VERIFIED against the user's Ollama Cloud key on 2026-07-28
// (POST /v1/chat/completions returned usage, not an "extra usage" rejection),
// EXCEPT ollama/kimi-k3, which is wired but Pro-plan-gated behind extra-usage
// credits (empty balance -> rejected). The namespaced catalog ids stay intact in
// config.model (so re-resolution routes them back to ollama, not the native
// z.ai/moonshot/deepseek same-name routes); ollamaWireModel strips "ollama/" to
// the bare endpoint id only at the request boundary (see ./ollama-wire.ts).
// Ollama Cloud catalog: only live frontier models are included in the picker.
const OLLAMA_MODELS = [
	"ollama/glm-5.4", // 2026-12-05: Cloud /api/chat canlı doğrulandı (200, "OK")
	"ollama/glm-5.3", // 753B MoE, 1M ctx — Z.ai flagship
	"ollama/glm-5.3-flash", // 321B, 1M ctx — aynı neslin hızlı tier'ı
	"ollama/deepseek-v4.1-flash", // 763B, 1M ctx — güncel DeepSeek (v4-pro legacyleşti)
	"ollama/kimi-k3", // 2.8T MoE, 1M ctx — açık ağırlıklı flagship
	"ollama/kimi-k3.1-pro", // 2.8T MoE, 1M ctx — aynı ailenin Pro tier'ı
	"ollama/minimax-m3.1-flash", // 428B, 1M ctx — MiniMax güncel
	"ollama/mimo-v2.6-pro", // 1.02T, 1M ctx — Xiaomi flagship
	"ollama/mimo-v2.6-flash", // 309B — aynı neslin hızlı tier'ı
	"ollama/nemotron-3-ultra", // 550B, 262K — NVIDIA ultra tier (Ollama Cloud deployment)
	"ollama/nemotron-3-super", // 120B, 262K — NVIDIA super tier
	"ollama/mistral-large-4", // 1.05T, 1M ctx — Mistral güncel flagship
	"ollama/hy4", // 774B VL, 1M ctx — Hunyuan 4
	"ollama/muse-spark-open", // 822B, 1M ctx — open weights
	"ollama/beam", // 501B, 1M ctx
	"ollama/inkling-2-small", // 594B, 1M ctx (adına rağmen frontier ölçek)
];

// Responses-API wire, exact-match ids (see detectProviderType + ZenithProvider).
// kie.ai serves grok and the gpt-5.6/gpt-6 family over its Responses API
// surface. The dated DeepSeek V4 snapshots (deepseek-v4-pro-0813, deepseek-v4-flash-0713)
// were dropped 2026-08-14: kie.ai's models endpoint no longer lists any
// DeepSeek id, and POSTing those model ids returns
// {"code":500,"msg":"The page does not exist"}.
// gpt-6-astra eklendi 2026-09-05 (kie.ai models endpoint canli dogrulandi:
// "gpt-6-astra ... Most capable model ... default_reasoning_level medium").
// O olmadan "gpt-" prefix kurali onu yanlislikla openai provider'a yonlendiriyordu.
// gpt-6-sol ve gpt-6-luna eklendi 2026-09-26: kie.ai /codex/v1/models canli
// dogrulandi (owned_by:kie, prioriteli sirada astra/sol/luna; ucunun de
// supported_reasoning_levels'i low..max). "gpt-" prefix kurali onlari da
// yanlislikla openai provider'a yonlendiriyordu — zenith exact-match'lari.
const ZENITH_MODELS = ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "grok-4-5", "gpt-5-6-luna"];

// Real xAI models, served by api.x.ai (OpenAI-compatible wire).
// Distinct from ZENITH_MODELS above, which is kie.ai's grok proxy: same family,
// different vendor, different key. Verified against xAI's model list 2026-07-25;
// Grok 3 / 4 / 4.1 were retired in May 2026 and now redirect, so they are not
// listed here.
//   grok-4.5       flagship, 500K context, $2/$6 per 1M tokens
//   grok-4.3       prior flagship, 1M context, $1.25/$2.50
//   grok-build-0.1 coding-tuned, 256K context, $1/$2
const XAI_MODELS = ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4.3", "grok-build-0.1"];

// grok-4.7 eklendi 2026-10-30: xAI güncel amiral (2026-09-21). OpenRouter canlı
// /models API'de x-ai/grok-4.7 olarak doğrulandı; bu makinede XAI_API_KEY yok,
// bu yüzden native seçilirse çağrı anında hata verir — grok-4.6 ile aynı
// docs-temelli "dürüst liste" prensibi. Keyli kullanım OpenRouter rotasıyla.
// grok-4.6 eklendi 2026-08-30: docs.x.ai/developers/models'e göre güncel
// flagship (sayfa 2026-08-21 tarihli; knowledge cutoff Şub 2026, 500K ctx,
// $2/$6 per 1M). Bu makinede XAI_API_KEY yokken seçilirse çağrı anında hata
// verir; anthropic girişleriyle aynı "dürüst liste" prensibi.

// Groq (api.groq.com/openai/v1, OpenAI-compatible). Restored 2026-08-09:
// these free-tier ids were dropped when the Groq provider was removed, but the
// user wants the old models back selectable in the /model picker. Model ids are
// namespaced "groq/" so detectProviderType routes them without SVELKA_PROVIDER.
const GROQ_MODELS = [
	"groq/openai/gpt-oss-120b", // 233ms, temiz "OK"
	"groq/openai/gpt-oss-20b", // 469ms
	"groq/qwen/qwen3.6-27b", // 3.1s, thinking blogu ile cevapliyor
	"groq/llama-3.3-70b-versatile", // 286ms, hala canli
	"groq/llama-3.1-8b-instant", // 238ms, hala canli
];

// AMD Token Lab (OpenAI-compatible endpoint; override via TOKENLAB_BASE_URL / TOKENLAB_API_KEY).
const TOKENLAB_MODELS = [
	"tokenlab/deepseek-v4.1-flash", // 1M ctx, vision, reasoning — aile flagshi
	"tokenlab/deepseek-v4-flash",
	"tokenlab/qwen3.8-27b",
	"tokenlab/gemma-4-31b-it",
	"tokenlab/minicpm5-2b",
];

/** Human label for picker/list output; the endpoint still receives the real id. */
export function modelCatalogDisplayName(model: string): string {
	return detectProviderType(model) === "anthropic" ? `${model}  · API / Console` : model;
}

/**
 * Human-readable provider label — the SINGLE source of truth for how a provider
 * type is named across the picker, the model-switch message, and error
 * attribution. "ollama" is named "Ollama Cloud" because every namespaced
 * ollama/<model> id routes to ollama.com/v1 (a local runtime is only reached via
 * an OLLAMA_BASE_URL override, an endpoint change, not a distinct catalog id).
 * This prevents "Ollama" from silently meaning "any open-weight model".
 */
export function providerDisplayLabel(type: string): string {
	switch (type) {
		case "deepseek":
			return "DeepSeek";
		case "minimax":
			return "MiniMax";
		case "anthropic":
			return "Anthropic";
		case "glm":
			return "GLM (z.ai)";
		case "nvidia":
			return "NVIDIA NIM";
		case "ollama":
			return "Ollama Cloud";
		case "openai":
			return "OpenAI";
		case "gemini":
			return "Gemini";
		case "openrouter":
			return "OpenRouter";
		case "moonshot":
			return "Moonshot";
		case "cloudflare":
			return "Cloudflare";
		case "oauth":
			return "OAuth";
		case "zenith":
			return "Zenith";
		case "xai":
			return "xAI";
		case "groq":
			return "Groq";
		case "tokenlab":
			return "AMD Token Lab";
		case "custom":
			return "Custom";
		case "experiential":
			return "Experiential";
		case "refuseless":
			return "Refuseless";
		default:
			return type;
	}
}

/** The cross-provider model list shown by the interactive picker. */
export function modelCatalog(): string[] {
	return [
		...DEEPSEEK_MODELS,
		"evren/glm-5.3",
		"evren/deepseek-v4.1-flash",
		"evren/qwen3.8-flash-next",
		...oauthModels(),
		...OPENAI_MODELS,
		...MINIMAX_MODELS,
		...ANTHROPIC_MODELS,
		...GLM_MODELS,
		...EXPERIENTIAL_MODELS,
		...REFUSELESS_MODELS,
		...GEMINI_MODELS,
		...MOONSHOT_MODELS,
		...OLLAMA_MODELS,
		...OPENROUTER_MODELS,
		...NVIDIA_MODELS,
		...ZENITH_MODELS,
		...XAI_MODELS,
		...GROQ_MODELS,
		...TOKENLAB_MODELS,
	];
}

/**
 * Formerly merged a provider's live GET /models dump into the picker. That was
 * wrong: NVIDIA NIM / OpenRouter / similar endpoints return hundreds of
 * unrelated ids (TTS, audio, image, embed: zyphra/*, zamba-*, writer models,
 * random gemma variants, …). Opening /model while on those providers flooded
 * the picker with uncurated junk.
 *
 * The picker is curated offline via modelCatalog() only. `discovered` is
 * accepted for API stability (call sites still pass it) and ignored.
 * To add a model: put it in the arrays above, not via live discovery.
 */
export function mergeModelCatalog(_discovered: string[]): string[] {
	return modelCatalog();
}

/**
 * Cheapest model per provider, for low-cost background work like the shadow
 * oracle. Returns undefined when the active provider has no clearly cheaper
 * tier (oauth/cloudflare/moonshot/openrouter), so the caller keeps the main
 * model. Ids match the catalog arrays above.
 */
export function cheapestModelForProvider(
	type: ProviderType,
): string | undefined {
	switch (type) {
		case "anthropic":
			return "claude-haiku-4-5-20251001";
		case "openai":
			return "gpt-5.4-nano";
		case "deepseek":
			return "deepseek-v4.1-flash";
		case "minimax":
			return "MiniMax-M3.1-Flash";
		case "glm":
			return "glm-4.5";
		case "gemini":
			return "gemini-2.5-flash";
		case "nvidia":
			return "mistralai/ministral-14b-instruct-2512";
		case "groq":
			return "groq/llama-3.1-8b-instant";
		case "tokenlab":
			return "tokenlab/deepseek-v4.1-flash";
		default:
			return undefined;
	}
}

export function catalogForType(type: ProviderType): string[] {
	switch (type) {
		case "openai":
			return OPENAI_MODELS;
		case "deepseek":
			return DEEPSEEK_MODELS;
		case "evren":
			return ["evren/glm-5.3", "evren/deepseek-v4.1-flash", "evren/qwen3.8-flash-next"];
		case "minimax":
			return MINIMAX_MODELS;
		case "anthropic":
			return ANTHROPIC_MODELS;
		case "glm":
			return GLM_MODELS;
		case "experiential":
			return EXPERIENTIAL_MODELS;
		case "refuseless":
			return REFUSELESS_MODELS;
		case "gemini":
			return GEMINI_MODELS;
		case "nvidia":
			return NVIDIA_MODELS;
		case "cloudflare":
			// Generic Workers-AI route kept for any future "@cf/…" id (set via
			// SVELKA_PROVIDER=cloudflare); no model is wired in the catalog today.
			return [];
		case "openrouter":
			return OPENROUTER_MODELS;
		case "ollama":
			return OLLAMA_MODELS;
		case "groq":
			return GROQ_MODELS;
		case "tokenlab":
			return TOKENLAB_MODELS;
		default:
			return [];
	}
}
