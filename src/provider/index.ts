import {
	canonicalModelId,
	catalogForType,
	detectProviderType,
	namesProviderNamespace,
} from "./model-catalog.ts";
export { canonicalModelId, cheapestModelForProvider, detectProviderType, mergeModelCatalog, modelCatalog, modelCatalogDisplayName, providerDisplayLabel } from "./model-catalog.ts";
// The provider factory + config resolution. Multi-provider dispatch, plus the
// fallback chain builder (createProviderChain) that fronts a primary with
// SVELKA_FALLBACK_MODELS for cross-provider failover.
import type { LLMProvider } from "./provider.ts";
import type {
	CompletionEvent,
	CompletionRequest,
	ProviderConfig,
	ProviderType,
	ProviderTransport,
	CredentialSource,
} from "../types/core.ts";
import { DeepSeekProvider, OpenAIProvider } from "./openai.ts";
import { OLLAMA_MODEL_IDS, ollamaWireModel } from "./ollama-wire.ts";
import { localOllamaBase } from "./vision.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { OAuthProvider } from "./oauth.ts";
import { EvolutionBrokerProvider } from "./evolution-broker.ts";
import { ZenithProvider } from "./zenith.ts";
import {
	readStoredAccessToken,
	readStoredGatewayBaseUrl,
} from "../auth/store.ts";
import { withFallback } from "../agent/fallback.ts";
import { withCredentialPool } from "./credential-pool.ts";
import { withConcurrencyLimit, concurrencyKey } from "./concurrency-limit.ts";
import { customBaseUrlSet, keystoreKeys } from "./keystore.ts";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { profileCredentialKeys } from "../profile/runtime.ts";
import { loadBundledKey } from "../license/llm-bundled.ts";
import { defaultModelEffort, resolveRuntimeEffort, resolveZeusWorkerModel, type WireEffort } from "./model-policy.ts";
import { credentialEnvKeys, PRIMARY_KEY_ENV, splitCredentialKeys } from "./credential-policy.ts";
import { guardEnterpriseProvider } from "../security/enterprise-policy.ts";
export { PRIMARY_KEY_ENV } from "./credential-policy.ts";





/** Provider types selectable via SVELKA_PROVIDER (single source of truth). */
const KNOWN_PROVIDER_TYPES = new Set<ProviderType>([
	"openai",
	"deepseek",
	"minimax",
	"anthropic",
	"glm",
	"experiential",
	"refuseless",
	"gemini",
	"openrouter",
	"moonshot",
	"ollama",
	"nvidia",
	"cloudflare",
	"oauth",
	"zenith",
	"xai",
	"groq",
	"tokenlab",
	"custom",
]);

/** Env var, or a legacy `/trial activate` gateway URL (discontinued $3 NIM SKU).
 *  Exported: also used by image/studio.ts to route paid image generation
 *  through the same metered gateway instead of local KIE_API_KEY BYOK. */
export function gatewayBaseUrl(): string | undefined {
	return (
		process.env.SVELKA_GATEWAY_BASE_URL ||
		readStoredGatewayBaseUrl() ||
		undefined
	);
}

/** The nakata.app inference gateway a signed-in account uses by default. */
const NAKATA_INFERENCE_GATEWAY = "https://nakata.app/cli-v1";

/** Provider types the gateway can proxy on behalf of a signed-in account.
 * ollama is DELIBERATELY absent: an Ollama deployment — a LOCAL runtime
 * (OLLAMA_BASE_URL at localhost/127.0.0.1) or Ollama Cloud (ollama.com/v1 with
 * the account-configured OLLAMA_API_KEY) — always talks to its own endpoint,
 * never through the account gateway. Routing ollama through the gateway broke
 * every ollama/* request in Sep 2026 (the gateway backend's upstream for these
 * models was overloaded and answered "Service temporarily overloaded"), so the
 * pre-gateway native route is the only supported one (see gatewayRouteFor). */
const GATEWAY_ELIGIBLE_TYPES = new Set<ProviderType>([
	"anthropic",
	"deepseek",
	"zenith",
]);

/** Local Claude Console API credential. Never exported to child processes or OAuth. */
function consoleCreditKey(type: ProviderType): string | undefined {
	if (type !== "anthropic" || process.env.SVELKA_PROFILE || process.env.SVELKA_RUNTIME_HOME || customBaseUrlSet(process.env)) return undefined;
	try {
		const file = join(process.env.HOME ?? homedir(), ".config", "nakata", "credits.key");
		if ((statSync(file).mode & 0o077) !== 0) return undefined;
		const key = readFileSync(file, "utf8").trim();
		return key.startsWith("sk-ant-") ? key : undefined;
	} catch {
		return undefined;
	}
}

function hasDirectProviderCredential(type: ProviderType): boolean {
	const storedKeys = customBaseUrlSet(process.env) ? [] : keystoreKeys(type);
	const profileKeys = profileCredentialKeys(type);
	if (profileKeys !== null) return profileKeys.length > 0 || storedKeys.length > 0;
	if (splitCredentialKeys(process.env.SVELKA_PROVIDER_KEYS).length > 0) return true;
	if (process.env.SVELKA_PROVIDER_KEY?.trim()) return true;
	return credentialEnvKeys(type).length > 0 || storedKeys.length > 0 || Boolean(consoleCreditKey(type));
}

/**
 * Resolve the gateway endpoint a deepseek/anthropic/zenith request should route to, or
 * undefined to use the provider's native endpoint.
 *
 *  • An explicit env gateway (SVELKA_GATEWAY_BASE_URL) always wins.
 *  • A stored /activate gateway stamp is only a fallback: if this device has a
 *    direct provider credential in env/profile/keystore, BYOK stays native.
 *  • Otherwise, a signed-in login-only install routes through the gateway with
 *    the OAuth access token as the bearer.
 *
 * ollama never matches: it is not gateway-eligible, so an ollama/* model keeps
 * its native route (local runtime, or ollama.com/v1 with OLLAMA_API_KEY).
 */
function gatewayRouteFor(type: ProviderType): string | undefined {
	if (!GATEWAY_ELIGIBLE_TYPES.has(type)) return undefined;
	const explicitEnvGateway = process.env.SVELKA_GATEWAY_BASE_URL?.trim();
	if (explicitEnvGateway) return explicitEnvGateway;
	if (hasDirectProviderCredential(type) || process.env.SVELKA_PROFILE) return undefined;
	const storedGateway = readStoredGatewayBaseUrl()?.trim();
	if (storedGateway) return storedGateway;
	if (readStoredAccessToken()) return NAKATA_INFERENCE_GATEWAY;
	return undefined;
}

/**
 * True when a resolved request is served through the Pistachio-managed gateway
 * (bearer-authenticated) rather than a BYOK direct-provider key.
 *
 * MUST mirror gatewayRouteFor/resolveApiKey exactly: that pair decides at
 * REQUEST time whether the OAuth bearer is injected as the credential, and
 * this function is the ONLY signal the entitlement gate consumes to decide
 * whether to enforce Pistachio Pro at all (CONTRACT A). Checking only the
 * explicit SVELKA_GATEWAY_BASE_URL/stamp condition here, while gatewayRouteFor
 * ALSO opts in a login-only clean-machine install (no stamp, no provider key,
 * but a stored OAuth access token), silently skipped enforcement for every
 * such install: a free/unentitled/revoked account on a fresh "/login only"
 * machine would still route through the paid gateway with zero subscription
 * check. Delegating to gatewayRouteFor keeps the two in permanent lockstep;
 * there must never be a second, hand-copied condition.
 *
 * BYOK requests (a user's own provider key, or any non-gateway provider)
 * return false and are therefore NOT gated by Pistachio Pro entitlement.
 */
export function isPistachioManagedRoute(config: {
	type: ProviderType;
}): boolean {
	if (!GATEWAY_ELIGIBLE_TYPES.has(config.type)) return false;
	return gatewayRouteFor(config.type) !== undefined;
}

/** Parse SVELKA_PROVIDER into a ProviderType, or undefined if unset/invalid. */
function providerOverride(): ProviderType | undefined {
	const raw = process.env.SVELKA_PROVIDER?.trim().toLowerCase();
	if (raw && KNOWN_PROVIDER_TYPES.has(raw as ProviderType)) {
		return raw as ProviderType;
	}
	return undefined;
}

function resolveEffort(): WireEffort | undefined {
	return resolveRuntimeEffort();
}

function defaultEffort(_type: ProviderType, model: string): "low" | undefined {
	return defaultModelEffort(model);
}

/** Runtime effort from env, for sub-agent spawns where the baked-in provider configEffort may be stale after /effort. */
export function runtimeEffort(): WireEffort | undefined {
	return resolveRuntimeEffort();
}

/**
 * Small/fast model for internal utility LLM calls (compaction summaries and
 * similar mechanical work), the small-fast-model analog. Unset →
 * the main model, so behaviour only changes when the operator opts in, e.g.
 * SVELKA_SMALL_FAST_MODEL=deepseek-v4-flash.
 */
export function smallFastModel(mainModel: string): string {
	const m = (process.env.NAKATA_SMALL_FAST_MODEL ?? process.env.SVELKA_SMALL_FAST_MODEL)?.trim();
	return m || mainModel;
}

/**
 * Zeus worker model. Priority:
 *   1. SVELKA_ZEUS_MODEL (explicit override)
 *   2. SVELKA_SMALL_FAST_MODEL (shared small/fast model)
 *   3. "one generation back" table for known families (cheaper mechanical work)
 *   4. the main model itself
 *
 * The generation-back table maps a main model to its prior-generation sibling
 * so Zeus workers (read-only, mechanical) run on a cheaper model in the same
 * family. The map is keyed by the lowercased main model; an Ollama-namespaced
 * id ("ollama/glm-5.2") is matched both with and without the prefix. Unknown
 * models fall through to the main model, so nothing breaks when a new id
 * appears.
 */
export function zeusWorkerModel(mainModel: string): string {
	return resolveZeusWorkerModel(mainModel);
}

/** Build a ProviderConfig for (type, model), pulling shared knobs from env. */
export function effectiveMaxTokens(model: string, base: number): number {
	// Provider-specific output-budget semantics. DeepSeek and Ollama Cloud
	// count reasoning tokens against the SAME output budget as visible text:
	// a low max_tokens with thinking enabled truncates the visible answer
	// with stop_reason length even though the model "worked". Give the
	// deepseek-v4 family a higher floor so reasoning + answer fit. Env
	// SVELKA_MAX_TOKENS always wins when explicitly set; otherwise the floor
	// applies. Other providers keep the configured base unchanged.
	if (process.env.SVELKA_MAX_TOKENS !== undefined) return base;
	const tail = model.toLowerCase().split("/").pop() ?? "";
	if (tail.startsWith("deepseek-v4") || tail.startsWith("deepseek-flash")) {
		return Math.max(base, 16384);
	}
	return base;
}

function transportFor(type: ProviderType): ProviderTransport {
	if (type === "anthropic" || type === "minimax") return "anthropic-messages";
	if (type === "zenith") return "responses";
	if (type === "oauth") return "oauth";
	return "openai-chat";
}

function credentialSourceFor(type: ProviderType, apiKey: string, baseUrl?: string): CredentialSource {
	if (type === "ollama" && isLocalOllamaBaseUrl(baseUrl)) return "local-keyless";
	if (!apiKey) return "missing";
	if (GATEWAY_ELIGIBLE_TYPES.has(type) && gatewayRouteFor(type)) return "gateway-oauth";
	if (process.env.SVELKA_PROFILE) return "profile";
	const primaryEnv = PRIMARY_KEY_ENV[type];
	if (process.env.SVELKA_PROVIDER_KEY || process.env.SVELKA_PROVIDER_KEYS || (primaryEnv && process.env[primaryEnv]) || credentialEnvKeys(type).some((k) => Boolean(process.env[k]))) return "env";
	if (keystoreKeys(type).length > 0) return "keystore";
	return "opaque";
}

/**
 * A namespaced `ollama/<id>` that is NOT a curated cloud catalog id came from
 * the Models panel's local /api/tags snapshot (e.g.
 * `ollama/hf.co/Goekdeniz-Guelmez/Josiefied-Qwen3-4B-abliterated-v1-gguf:Q4_K_M`).
 * Those models exist only on the local daemon — sending them to ollama.com
 * returns 404 "model not found" (live 2026-11-21). The curated list is the
 * source of truth for which ids are cloud deployments; anything else under
 * ollama/ is local. ollamaWireModel already strips the prefix to the bare id
 * the daemon expects, so only the endpoint needs correcting here.
 */
export function isLocalOllamaModel(model: string): boolean {
	if (!model.startsWith("ollama/")) return false;
	// Explicit `:cloud` tag (matching `ollama list` output, e.g.
	// `ollama/glm-5.3-flash:cloud`) targets Ollama Cloud, never a local GGUF.
	if (model.endsWith(":cloud")) return false;
	return !(model in OLLAMA_MODEL_IDS) && !catalogForType("ollama").includes(model);
}

function buildConfig(
	type: ProviderType,
	model: string,
	apiKey: string = resolveApiKey(type),
	explicit = false,
): ProviderConfig {
	// An id that names its provider (`evren/deepseek-v4-flash`, `ollama/glm-5.2`)
	// is already an explicit vendor choice, even when the caller re-resolves it
	// from persisted state or a default without passing { explicit: true }. Marking
	// it explicit keeps the cross-provider fallback guard active, so a named
	// deployment is never silently backed by a different provider (the user reads
	// the fallback's error as the named provider's). Same-provider failover stays.
	const explicitSelection = explicit || namesProviderNamespace(model);
	// NOTE: config.model keeps the FULL namespaced id (e.g. "ollama/glm-5.2"), NOT
	// the bare Ollama name. The id is self-identifying so every later
	// resolveProviderConfig()/detectProviderType() (fallback chain, /effort
	// rebuild, model-state re-resolve) routes it back to "ollama" instead of
	// mis-detecting the bare "glm-5.2" as native z.ai GLM. The "ollama/" prefix is
	// stripped to the wire name only at the request boundary in OpenAIProvider
	// (ollamaWireModel), which is the single place the id hits the endpoint.
	const baseUrl =
		type === "ollama" && isLocalOllamaModel(model)
			? normalizeOllamaBaseUrl(localOllamaBase())
			: resolveBaseUrl(type);
	const config: ProviderConfig = {
		type,
		apiKey,
		baseUrl,
		model,
		maxTokens: effectiveMaxTokens(model, Number.parseInt(process.env.SVELKA_MAX_TOKENS ?? "8192", 10)),
		temperature: process.env.SVELKA_TEMPERATURE
			? Number.parseFloat(process.env.SVELKA_TEMPERATURE)
			: undefined,
		reasoningEffort: resolveEffort() ?? defaultEffort(type, model),
		...(explicitSelection ? { explicit: true } : {}),
		route: Object.freeze({
			model, provider: type, endpoint: baseUrl, transport: transportFor(type),
			credentialSource: credentialSourceFor(type, apiKey, baseUrl),
			explicit: explicitSelection,
		}),
	};
	// Observability (SVELKA_DEBUG_PROVIDER=1): make an unexpected route easy to
	// diagnose — which model resolved to which provider/endpoint. The API key is
	// NEVER logged, only whether one is present.
	if (process.env.SVELKA_DEBUG_PROVIDER === "1") {
		const wireId = ollamaWireModel(model);
		process.stderr.write(
			`[provider] model=${model} -> provider=${type} endpoint=${config.baseUrl} providerModelId=${wireId} apiKey=${config.apiKey ? "present" : "absent"}\n`,
		);
	}
	return config;
}





const DEFAULT_MODEL = "gemini-4-hydrogen";
const DEEPSEEK_DEFAULT_MODEL = "deepseek-v4.1-flash";
const OPENROUTER_DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
const ORCAROUTER_DEFAULT_MODEL = "tencent/hy4-preview-free";

// No model chosen: serve the default through whichever provider the user has a
// key for. Gemini 4 Hydrogen leads when GEMINI_API_KEY/GOOGLE_API_KEY is present;
// otherwise fall back to DeepSeek/OpenRouter/OrcaRouter keys, or gemini-4-hydrogen.
function defaultModel(): string {
	if (resolveApiKey("gemini")) return DEFAULT_MODEL;
	if (resolveApiKey("deepseek")) return DEEPSEEK_DEFAULT_MODEL;
	if (resolveApiKey("openrouter")) return OPENROUTER_DEFAULT_MODEL;
	if (resolveApiKey("orcarouter")) return ORCAROUTER_DEFAULT_MODEL;
	return DEFAULT_MODEL;
}

export function resolveProviderConfig(
	model?: string,
	opts?: { explicit?: boolean },
): ProviderConfig {
	// Migrate a legacy id to its canonical deployment BEFORE any provider/endpoint
	// resolution, so a persisted old id routes to the correct current deployment.
	const rawModel = model ?? process.env.SVELKA_MODEL ?? defaultModel();
	const resolvedModel = canonicalModelId(rawModel);
	// An id that names its provider ("evren/…", "ollama/…", "nvidia/…") is a
	// self-identifying explicit choice, exactly like a /model pick. Treating it
	// that way keeps providerOverride()/SVELKA_PROVIDER from re-routing it AND
	// keeps the cross-provider fallback guard active, so a named deployment is
	// never silently backed by another provider whose error then looks like the
	// named one's (live 2026-09-22: a persisted "evren/deepseek-v4" resolving as
	// explicit→custom + falling back to Ollama, reported as "evren returns an
	// Ollama 429").
	const explicitSelection = opts?.explicit === true || namesProviderNamespace(resolvedModel);
	// SVELKA_PROVIDER overrides prefix detection. Needed when a model id can't be
	// inferred (OpenRouter "vendor/model" slugs, NIM models, a bespoke endpoint).
	//
	// EXCEPTION: an EXPLICIT user model choice (the /model picker or `/model
	// <name>`) must derive its provider from the chosen id, NOT from a stale
	// SVELKA_PROVIDER left over from a previous provider. Otherwise switching e.g.
	// Gemini -> GLM kept type=gemini and drove the GLM id at the Gemini endpoint
	// (provider drift; the id looked "lost" because it no longer matched its
	// provider). Only skip the override when the id is self-identifying
	// (detectProviderType returns something other than the generic "custom"); a
	// "custom"/bespoke id still needs the override to know where to route.
	if (explicitSelection && model) {
		const detected = detectProviderType(resolvedModel);
		if (detected !== "custom")
			return buildConfig(detected, resolvedModel, resolveApiKey(detected), true);
	}
	const type = providerOverride() ?? detectProviderType(resolvedModel);
	return buildConfig(type, resolvedModel, resolveApiKey(type), explicitSelection);
}

/**
 * Fallback provider configs from SVELKA_FALLBACK_MODELS (comma-separated model
 * ids tried in order when the primary fails). Each entry's provider type is
 * detected from its OWN id, NOT SVELKA_PROVIDER, which pins only the primary, so
 * a chain can cross providers (e.g. a DeepSeek primary falling back to MiniMax).
 * Dropped: the primary model itself, duplicates, and any entry with no usable API
 * key (outside gateway mode), so an unreachable provider never enters the chain.
 */
export function resolveFallbackConfigs(primaryModel: string): ProviderConfig[] {
	const raw = process.env.SVELKA_FALLBACK_MODELS;
	if (!raw) return [];
	const seen = new Set<string>([primaryModel]);
	const configs: ProviderConfig[] = [];
	for (const entry of raw.split(",")) {
		const model = entry.trim();
		if (!model || seen.has(model)) continue;
		seen.add(model);
		const cfg = buildConfig(detectProviderType(model), model);
		if (
			!cfg.apiKey &&
			!(
				(cfg.type === "anthropic" || cfg.type === "deepseek" || cfg.type === "zenith") &&
				process.env.SVELKA_GATEWAY_BASE_URL?.trim()
			)
		)
			continue;
		configs.push(cfg);
	}
	return configs;
}

export function resolveApiKeys(type: ProviderType): string[] {
	const storedKeys = customBaseUrlSet(process.env) ? [] : keystoreKeys(type);
	const profileKeys = profileCredentialKeys(type);
	if (profileKeys !== null) return [...new Set([...profileKeys, ...storedKeys])];
	const poolOverride = splitCredentialKeys(process.env.SVELKA_PROVIDER_KEYS);
	if (poolOverride.length > 0) return poolOverride;
	if (process.env.SVELKA_PROVIDER_KEY) return [process.env.SVELKA_PROVIDER_KEY];

	const explicitEnvGateway = process.env.SVELKA_GATEWAY_BASE_URL?.trim();
	if (GATEWAY_ELIGIBLE_TYPES.has(type) && explicitEnvGateway) {
		const token = readStoredAccessToken();
		return token ? [token] : [];
	}

	const creditKey = consoleCreditKey(type);
	const directKeys = [...new Set([...credentialEnvKeys(type), ...storedKeys, ...(creditKey ? [creditKey] : [])])];
	if (directKeys.length > 0 || process.env.SVELKA_PROFILE) return directKeys;

	if (GATEWAY_ELIGIBLE_TYPES.has(type) && (readStoredGatewayBaseUrl()?.trim() || readStoredAccessToken())) {
		const token = readStoredAccessToken();
		return token ? [token] : [];
	}
	return directKeys;
}

function resolveApiKey(type: ProviderType): string {
	const keys = resolveApiKeys(type);
	if (keys.length > 0) return keys[0];
	// An active profile is fail-closed: absence from credentialEnv must not fall
	// through to the operator's global provider credentials or OAuth state.
	if (process.env.SVELKA_PROFILE) return "";
	const override = process.env.SVELKA_PROVIDER_KEY;
	if (override) return override;
	// Gateway mode: authenticate inference with the stored OAuth access token
	// instead of a raw provider key. The token is sent as a Bearer by the
	// OpenAI-compatible client, the wire format nakata.app expects. Only
	// anthropic + deepseek + zenith route through the gateway (see
	// resolveBaseUrl/GATEWAY_ELIGIBLE_TYPES), and only when gatewayRouteFor opts
	// in (explicit stamp, or a login-only install with no provider key for this
	// type).
	if (gatewayRouteFor(type)) {
		const token = readStoredAccessToken();
		if (token) return token;
	}
	switch (type) {
		case "deepseek":
			return process.env.DEEPSEEK_API_KEY ?? "";
		case "minimax":
			return process.env.MINIMAX_API_KEY ?? "";
		case "anthropic":
			return process.env.ANTHROPIC_API_KEY ?? "";
		case "glm":
			// z.ai key, added to the env later; empty until then (route is ready).
			return process.env.ZAI_API_KEY ?? process.env.GLM_API_KEY ?? "";
		case "evren":
			return process.env.EVREN_API_KEY ?? "";
		case "experiential":
			return process.env.EXPL_API_KEY ?? "";
		case "refuseless":
			return process.env.REFUSELESS_API_KEY ?? "";
		case "gemini":
			return process.env.GEMINI_API_KEY ?? "";
		case "openrouter":
			// BYOK env wins; otherwise fall back to the spend-capped bundled key a
			// paid pro/team activation stored (see license/llm-bundled.ts), so
			// those plans work with zero key setup.
			return process.env.OPENROUTER_API_KEY ?? loadBundledKey()?.key ?? "";
		case "orcarouter":
			return process.env.ORCAROUTER_API_KEY ?? "";
		case "moonshot":
			return process.env.MOONSHOT_API_KEY ?? "";
		case "ollama":
			return process.env.OLLAMA_API_KEY ?? "";
		case "nvidia":
			return process.env.NVIDIA_API_KEY ?? "";
		case "cloudflare":
			return process.env.CLOUDFLARE_API_TOKEN ?? "";

		case "zenith":
			// KIE_API_KEY fallback: the raw endpoint key is already set up on this
			// machine for image/video generation, no separate onboarding step needed.
			return process.env.ZENITH_API_KEY ?? process.env.KIE_API_KEY ?? "";
		case "xai":
			return process.env.XAI_API_KEY ?? "";
		case "oauth":
			return "oauth";
		default:
			return process.env.OPENAI_API_KEY ?? "";
	}
}

function normalizeOllamaBaseUrl(raw: string): string {
	const value = raw.trim().replace(/\/+$/, "");
	if (!isLocalOllamaBaseUrl(value)) return value;
	try {
		const url = new URL(value);
		const path = url.pathname.replace(/\/+$/, "");
		if (path === "" || path === "/") url.pathname = "/v1";
		return url.toString().replace(/\/$/, "");
	} catch {
		return value;
	}
}

function resolveBaseUrl(type: ProviderType): string | undefined {
	// Gateway mode routes inference through the configured nakata.app gateway.
	// The gateway proxies DeepSeek (OpenAI wire), Anthropic (Messages wire), and
	// Zenith/KIE GPT-6 models (Responses wire). Every other provider goes to its own endpoint, so the selected model
	// always talks to its native provider, never to the gateway by accident.
	// gatewayRouteFor opts in on an explicit gateway (env SVELKA_GATEWAY_BASE_URL
	// or a stored gateway_base_url stamp) OR a login-only install with no
	// provider key for this type; a bare pst_ token must not silently re-route
	// a working direct key. ollama is never gateway-routed (see
	// GATEWAY_ELIGIBLE_TYPES).
	const gateway = gatewayRouteFor(type);
	if (gateway) return gateway;
	switch (type) {
		case "deepseek":
			return process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1";
		case "minimax":
			// MiniMax speaks the Anthropic Messages wire, not OpenAI chat/completions;
			// its endpoint is the /anthropic host (AnthropicProvider appends /v1/messages).
			return process.env.MINIMAX_BASE_URL ?? "https://api.minimax.io/anthropic";
		case "anthropic":
			return process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
		case "glm":
			return process.env.ZAI_BASE_URL ?? "https://api.z.ai/api/paas/v4";
		case "evren":
			return process.env.EVREN_BASE_URL ?? "https://evren-llmapi.ssyz.org.tr/v1";
		case "experiential":
			return process.env.EXPL_BASE_URL ?? "https://api.experientiallabs.ai/v1";
		case "refuseless":
			return process.env.REFUSELESS_BASE_URL ?? "https://api.refuseless.com/v1";
		case "gemini":
			// Gemini's OpenAI-compatible surface.
			return (
				process.env.GEMINI_BASE_URL ??
				"https://generativelanguage.googleapis.com/v1beta/openai"
			);
		case "openrouter":
			return process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";
		case "orcarouter":
			return process.env.ORCAROUTER_BASE_URL ?? "https://api.orcarouter.ai/v1";
		case "moonshot":
			return process.env.MOONSHOT_BASE_URL ?? "https://api.moonshot.ai/v1";
		case "ollama": {
			// Svelka uses Ollama's OpenAI-compatible wire. Local users commonly set
			// OLLAMA_BASE_URL to the daemon root (http://localhost:11434); normalize
			// that root to /v1 so OpenAIProvider does not request /chat/completions
			// from the native API root and receive a 404.
			const base = process.env.OLLAMA_BASE_URL ?? "https://ollama.com/v1";
			return normalizeOllamaBaseUrl(base);
		}
		case "nvidia":
			return (
				process.env.NVIDIA_BASE_URL ?? "https://integrate.api.nvidia.com/v1"
			);
		case "cloudflare": {
			// Workers AI OpenAI-compatible surface; the account id is part of the path,
			// so the default is built from CLOUDFLARE_ACCOUNT_ID. Inert (undefined,
			// errors honestly at call time) until the account id is set.
			if (process.env.CLOUDFLARE_BASE_URL)
				return process.env.CLOUDFLARE_BASE_URL;
			const acct = process.env.CLOUDFLARE_ACCOUNT_ID;
			return acct
				? `https://api.cloudflare.com/client/v4/accounts/${acct}/ai/v1`
				: undefined;
		}

		case "zenith":
			return process.env.ZENITH_BASE_URL ?? "https://api.kie.ai/codex/v1";
		case "xai":
			// xAI speaks the OpenAI chat/completions wire.
			return process.env.XAI_BASE_URL ?? "https://api.x.ai/v1";
		case "groq":
			return process.env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1";
		case "tokenlab":
			// AMD Token Lab (OpenAI-compatible endpoint or optional local proxy).
			// Override with TOKENLAB_BASE_URL.
			return process.env.TOKENLAB_BASE_URL ?? "http://127.0.0.1:8799/v1";
		case "openai":
			return process.env.OPENAI_BASE_URL;
		default:
			return process.env.CUSTOM_LLM_BASE_URL;
	}
}















// OLLAMA_MODEL_IDS + ollamaWireModel live in ./ollama-wire.ts (importable by
// OpenAIProvider without an index<->openai import cycle); re-export for callers
// that already reach for them via the provider index.
export { OLLAMA_MODEL_IDS, ollamaWireModel } from "./ollama-wire.ts";










// Vision capability lives in one place: provider/vision.ts modelSupportsVision
// (pattern-based, covers OpenAI + Anthropic + Gemini + explicit-vision ids). This
// module previously had a second, exact-match copy that only knew 3 Anthropic ids
// (and missed every OpenAI vision model); it was replaced by a re-export of the
// canonical one so existing importers (tui, smoke-vision-guard) keep working.
export { modelSupportsVision } from "./vision.ts";









/**
 * Build the provider the agent actually runs against: the primary for `config`
 * plus any SVELKA_FALLBACK_MODELS chained behind it (cross-provider fallback).
 * With no fallbacks configured this returns the bare primary, identical to
 * createProvider. Use this at every entrypoint that selects a model.
 */
export function createProviderChain(config: ProviderConfig): LLMProvider {
	const chain = resolveProviderChainConfigs(config);
	const primary = createProviderPool(chain[0]);
	if (chain.length === 1) return primary;
	return withFallback(chain.map(createProviderPool));
}

/**
 * The exact ordered ProviderConfig list createProviderChain will build — primary
 * plus the fallbacks that survive the explicit-selection guard. Split out so the
 * live-path regression can assert the CHAIN COMPOSITION (no silent Ollama behind
 * an explicit NVIDIA pick) without constructing real providers.
 *
 * EXPLICIT-SELECTION GUARD (live-regression fix): when the user explicitly chose
 * this deployment, a configured SVELKA_FALLBACK_MODELS chain (often set by a
 * profile) must NOT silently back it with a DIFFERENT provider. Otherwise
 * selecting NVIDIA Nemotron and hitting an early NVIDIA error would fall through
 * to an Ollama fallback and surface as an Ollama-provider error (CONTRACT
 * 10/12/27). Same-provider failover (credential/model within the chosen
 * provider) is preserved.
 */
export function resolveProviderChainConfigs(
	config: ProviderConfig,
): ProviderConfig[] {
	let fallbacks = resolveFallbackConfigs(config.model);
	if (config.explicit) {
		fallbacks = fallbacks.filter((f) => f.type === config.type);
	}
	return [config, ...fallbacks];
}

/** Test-only view of the chain composition (see resolveProviderChainConfigs). */
export function buildFallbackChainForTest(
	config: ProviderConfig,
): ProviderConfig[] {
	return resolveProviderChainConfigs(config);
}

/** Build one model backed by every configured credential. Calls rotate the
 * starting credential; failover remains streaming-safe through withFallback. */
export function createProviderPool(config: ProviderConfig): LLMProvider {
	const keys = resolveApiKeys(config.type);
	const configs =
		keys.length > 0 ? keys.map((apiKey) => ({ ...config, apiKey })) : [config];
	return withCredentialPool(configs.map((cfg) => createProvider(cfg)));
}

/** Thrown when no credentials resolve for the selected provider. Rendered as a
 * clean onboarding message (no stack trace, no "[fatal]") at the entrypoints. */
export class CredentialsError extends Error {
	readonly isCredentialsError = true;
	constructor(message: string) {
		super(message);
		this.name = "CredentialsError";
	}
}

export function credentialsMessage(config: ProviderConfig): string {
	// The default DeepSeek model also runs on OpenRouter (see defaultModel), and that is
	// the key the landing page tells a new user to set.
	if (config.type === "deepseek" && config.model === DEEPSEEK_DEFAULT_MODEL)
		return "no API key: set OPENROUTER_API_KEY (or DEEPSEEK_API_KEY), or switch models with /model (--model in headless)";
	const envVar = PRIMARY_KEY_ENV[config.type] ?? "OPENAI_API_KEY";
	return `no API key for ${config.type}: set ${envVar}, or switch models with /model (--model in headless)`;
}

/** Whether a usable credential resolves for this provider. */
export function isLocalOllamaBaseUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		const host = new URL(baseUrl).hostname.toLowerCase();
		return host === "localhost" || host === "127.0.0.1" || host === "::1";
	} catch {
		return false;
	}
}

export function hasCredentials(config: ProviderConfig): boolean {
	if (config.type === "oauth") return true; // OAuth, no API key
	if (config.type === "ollama" && isLocalOllamaBaseUrl(config.baseUrl)) return true;
	// config.apiKey is already resolved by buildConfig (resolveApiKey), so it
	// reflects BOTH a direct provider key AND an explicit gateway bearer token.
	// Gate purely on that: the old gatewayBaseUrl() check also matched the
	// STORED gateway URL (readStoredGatewayBaseUrl), which made a deepseek /
	// anthropic config look configured while resolveApiKey still returned ""
	// (the stored token only applies under an EXPLICIT SVELKA_GATEWAY_BASE_URL).
	// That asymmetry built an OpenAI-compatible client with an empty key and
	// crashed the whole CLI at startup in environments without the env keys
	// (e.g. a GUI-spawned process) — even for commands like /login status.
	return Boolean(config.apiKey && config.apiKey.trim());
}

/**
 * Stand-in provider used when no credentials resolve. It lets the app boot into a
 * normal TUI (banner, prompt, commands) instead of hard-exiting: the SDK client is
 * never constructed, so nothing throws at startup. The friendly onboarding error
 * only surfaces when the user actually sends a turn, where the TUI/headless catch
 * renders it inline, the way other agent CLIs onboard a first-run user.
 */
class UnconfiguredProvider implements LLMProvider {
	readonly type: ProviderType;
	readonly model: string;
	private readonly message: string;
	constructor(config: ProviderConfig) {
		this.type = config.type;
		this.model = config.model;
		this.message = credentialsMessage(config);
	}
	// eslint-disable-next-line require-yield
	async *complete(
		_request: CompletionRequest,
	): AsyncGenerator<CompletionEvent> {
		throw new CredentialsError(this.message);
	}
	async completeSync(_request: CompletionRequest): Promise<string> {
		throw new CredentialsError(this.message);
	}
	async healthCheck(): Promise<boolean> {
		return false;
	}
	async listModels(): Promise<string[]> {
		return [];
	}
}

function enterpriseEndpoint(config: ProviderConfig): string | undefined {
  // OpenAI SDK uses this default when no OPENAI_BASE_URL override exists.
  if (config.baseUrl) return config.baseUrl;
  if (config.type === "openai") return "https://api.openai.com/v1";
  return undefined;
}

export function createProvider(
	config: ProviderConfig,
	concurrencyKeyOverride?: string,
): LLMProvider {
	if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
		const fs = require("node:fs") as typeof import("node:fs");
		fs.appendFileSync(
			"/tmp/nakata-spin.log",
			`${Date.now()} createProvider type=${config.type} key=${config.apiKey ? `set(${config.apiKey.length})` : "EMPTY"} base=${config.baseUrl}\n`,
		);
	}
	// Internal evolution-only transport: provider credentials stay on the trusted host.
	// The sandbox receives model events over framed stdio.
	if (process.env.SVELKA_EVOLUTION_BROKER === "1") {
		return withConcurrencyLimit(
			guardEnterpriseProvider(new EvolutionBrokerProvider(config.type, config.model), enterpriseEndpoint(config), config.type),
			concurrencyKeyOverride ?? ("evolution-broker:" + config.type + ":" + config.model),
		);
	}
	if (!hasCredentials(config)) return guardEnterpriseProvider(new UnconfiguredProvider(config), enterpriseEndpoint(config), config.type);
	// The wire model id (Ollama namespaced ids are stripped to the bare name at
	// the request boundary; the key must match what actually hits the endpoint so
	// every caller of the same endpoint+model shares one concurrency cap).
	const wireModel = ollamaWireModel(config.model);
	if (config.type === "custom" && config.model.includes("/") && !config.baseUrl) {
		throw new Error(
			`No provider route for "${config.model}": "${config.model.split("/")[0]}/" is not a known provider namespace. Set CUSTOM_LLM_BASE_URL to an OpenAI-compatible endpoint or use a supported model id.`,
		);
	}
	let provider: LLMProvider;
	switch (config.type) {
		case "deepseek":
			provider = new DeepSeekProvider(config);
			break;
		case "minimax":
		case "anthropic":
			// Both ride the Anthropic Messages wire; the catalog feeds listModels.
			provider = new AnthropicProvider(config, catalogForType(config.type));
			break;
		case "ollama":
			// Local Ollama is intentionally keyless. The OpenAI SDK constructor still
			// requires a non-empty placeholder credential even though the local daemon
			// ignores Authorization; cloud Ollama keeps its real configured key.
			provider = new OpenAIProvider({
				...config,
				apiKey:
					config.apiKey ||
					(isLocalOllamaBaseUrl(config.baseUrl) ? "ollama-local" : ""),
				model: wireModel,
			});
			break;
		case "openai":
		case "glm":
		case "evren":
		case "experiential":
		case "refuseless":
		case "gemini":
		case "openrouter":
		case "orcarouter":
		case "moonshot":
		case "nvidia":
		case "cloudflare":
		case "xai":
		case "groq":
		case "tokenlab":
		case "custom": {
			// Wire model: the evren gateway expects bare catalog ids
			// ("glm-5.3"), not namespaced ones ("evren/glm-5.3"). Strip the
			// namespace for OpenAI-compatible calls; other types pass through.
			// Token Lab upstream id'leri case-sensitive; yerel tokenlab-proxy
			// (varsayilan baseUrl) kucuk harf id'yi cevirir, o yuzden burada sadece
			// namespace strip yeterli (tokenlab/deepseek-v4.1-flash -> deepseek-v4.1-flash).
			const evrenWire = config.type === "evren" && config.model.startsWith("evren/")
				? config.model.slice("evren/".length)
				: (config.type === "tokenlab" && config.model.startsWith("tokenlab/")
					? config.model.slice("tokenlab/".length)
					: config.model);
			provider = new OpenAIProvider({ ...config, model: evrenWire });
			break;
		}
		case "zenith":
			provider = new ZenithProvider(config);
			break;
		case "oauth":
			provider = new OAuthProvider(config.model, config.reasoningEffort);
			break;
		default:
			throw new Error(`Unknown provider type: ${config.type}`);
	}
	// Cap concurrent in-flight streams per endpoint. A single turn fans out to
	// several callers (main turn, shadow, verification, BTW, goal check) that all
	// build their own provider instance; without a process-scoped cap they burst
	// the same cloud endpoint and trip its 429. See concurrency-limit.ts.
	// `concurrencyKeyOverride` lets a caller opt out of sharing the main agent's
	// slots (e.g. /cothink gets its own lane so a long benchmark never blocks
	// the interactive turn).
	return withConcurrencyLimit(
		guardEnterpriseProvider(provider, enterpriseEndpoint(config), config.type),
		concurrencyKeyOverride ??
			concurrencyKey(config.type, config.baseUrl ?? "", wireModel),
	);
}
