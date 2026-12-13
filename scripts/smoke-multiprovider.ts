#!/usr/bin/env bun

// Smoke test: multi-provider config resolution (the #1 feature). All listed
// providers are OpenAI-compatible, so svelka serves them by EXTENDING the
// provider abstraction (detection + key/base-URL table), not by running a
// separate proxy process like sienna-proxy.mjs. This suite verifies the table
// and the SVELKA_PROVIDER override, edge-cases first: unknown models, invalid
// overrides, prefix collisions, missing keys.
//
// Hermetic: pure functions over env vars. No network, no API key, no process.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unwrapConcurrencyLimit } from "../src/provider/concurrency-limit.ts";
import {
	createProvider,
	detectProviderType,
	modelCatalog,
	modelCatalogDisplayName,
	resolveProviderConfig,
} from "../src/provider/index.ts";
import { OpenAIProvider } from "../src/provider/openai.ts";
import type { ProviderType } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

// Provider-resolution depends on env vars. Snapshot and restore so the suite is
// order-independent and leaks nothing into sibling suites.
const BASE_TOUCHED = [
	// A name here may carry either namespace: NAKATA_* is authoritative and
	// SVELKA_* is the legacy fallback (see src/compat/nakata-env.ts). The build
	// script bridges every inherited SVELKA_* to an unset NAKATA_* twin, so
	// clearing only one spelling left the other alive and the gate resolved an
	// effort/model the case never set ("92 passed, 2 failed" on the Flash
	// reasoning defaults, reproducible only under the build's env). Both
	// spellings of every touched setting are cleared and restored together.
	...Object.keys(process.env).filter(name => /(?:_API_KEYS?|_API_TOKENS?)$/.test(name)),
	"SVELKA_PROVIDER",
	"SVELKA_MODEL",
	"SVELKA_PROVIDER_KEY",
	"SVELKA_PROVIDER_KEYS",
	"SVELKA_PROFILE",
	// NOTE: SVELKA_RUNTIME_HOME is deliberately NOT in TOUCHED. It is the global
	// test-isolation pin (set once to FAKE_HOME); clearEnv must never wipe it, or
	// runtimeHome() falls back to the real homedir() and the auth token leaks back.
	"SVELKA_EFFORT",
	"SVELKA_EFFORT_LEVEL",
	"SVELKA_REASONING_EFFORT",
	"SVELKA_GATEWAY_BASE_URL",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_BASE_URL",
	"DEEPSEEK_API_KEY",
	"MINIMAX_API_KEY",
	"GEMINI_API_KEY",
	"OPENROUTER_API_KEY",
	"MOONSHOT_API_KEY",
	"ZAI_API_KEY",
	"NVIDIA_API_KEY",
	"XAI_API_KEY",
	"OPENAI_API_KEY",
	"DEEPSEEK_BASE_URL",
	"GEMINI_BASE_URL",
	"OPENROUTER_BASE_URL",
	"MOONSHOT_BASE_URL",
	"ZAI_BASE_URL",
	"NVIDIA_BASE_URL",
	"XAI_BASE_URL",
	"OPENAI_BASE_URL",
	"CUSTOM_LLM_BASE_URL",
];
const TOUCHED = [
	...new Set(
		BASE_TOUCHED.flatMap((name) => {
			const twin = name.startsWith("SVELKA_")
				? `NAKATA_${name.slice("SVELKA_".length)}`
				: name.startsWith("NAKATA_")
					? `SVELKA_${name.slice("NAKATA_".length)}`
					: null;
			return twin ? [name, twin] : [name];
		}),
	),
];
const SAVED = new Map<string, string | undefined>();
for (const k of TOUCHED) SAVED.set(k, process.env[k]);
function clearEnv(): void {
	for (const k of TOUCHED) delete process.env[k];
}
function restoreEnv(): void {
	for (const k of TOUCHED) {
		const v = SAVED.get(k);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
}

// resolveProviderConfig() reads the stored gateway base URL from
// ~/.svelka/auth.json: a pst_ access token on the dev machine silently
// redirects every default base-url case to the gateway (suite failure
// nowhere near the tested code). Keep the suite hermetic by pointing HOME at
// an empty temp dir for the whole run; the stored-gateway case below opts
// back in by writing its own auth.json. os.homedir() re-reads $HOME on every
// call (no cache), so the redirect is live.
const REAL_HOME = process.env.HOME;
const REAL_RUNTIME_HOME = process.env.SVELKA_RUNTIME_HOME;
const FAKE_HOME = mkdtempSync(join(tmpdir(), "svelka-smoke-mp-"));
process.env.HOME = FAKE_HOME;
// store.ts resolves the auth path via runtimeHome() (SVELKA_RUNTIME_HOME ||
// homedir()); pinning HOME alone is NOT enough because homedir() reads the
// passwd entry, not $HOME. Pin the runtime home so key/base-url resolution
// cannot read the operator's real ~/.svelka/auth.json (the pst_ gateway token
// that was leaking into every provider-key assertion).
process.env.SVELKA_RUNTIME_HOME = FAKE_HOME;

function main(): void {
	clearEnv();

	// ── model-prefix detection ─────────────────────────────────────────────────
	{
		const cases: Array<[string, ProviderType]> = [
			["deepseek-v4-pro", "deepseek"],
			["minimax", "minimax"],
			["minimax-m3", "minimax"],
			["gemini-3.5-flash", "gemini"],
			["moonshot-v1-8k", "moonshot"],
			["kimi-k2", "moonshot"],
			["glm-4.6", "glm"],
			["nvidia/llama-3.2-11b", "nvidia"],
			["gpt-5.5", "oauth"],
			["grok-4.5", "xai"],
			["gpt-4o", "openai"],
			["o1-preview", "openai"],
			["o3-mini", "openai"],
			// Anthropic Messages wire: every claude/opus/sonnet/haiku prefix routes
			// to anthropic. Untested before; a regression would drop claude models to
			// "custom" and serve them on the wrong wire protocol.
			["claude-opus-4-8", "anthropic"],
			["opus-4", "anthropic"],
			["sonnet-4-6", "anthropic"],
			["haiku-4-5", "anthropic"],
		];
		for (const [model, expected] of cases) {
			check(
				`detect ${model} -> ${expected}`,
				detectProviderType(model) === expected,
			);
		}
	}
	check(
		"DeepSeek Flash defaults to low reasoning for interactive speed",
		resolveProviderConfig("deepseek-v4-flash").reasoningEffort === "low",
	);
	check(
		"explicit SVELKA_EFFORT still overrides the Flash speed default",
		(() => {
			process.env.SVELKA_EFFORT = "high";
			const effort = resolveProviderConfig("deepseek-v4-flash").reasoningEffort;
			delete process.env.SVELKA_EFFORT;
			return effort === "high";
		})(),
	);
	check(
		"detect is case-insensitive (DeepSeek-V4)",
		detectProviderType("DeepSeek-V4") === "deepseek",
	);
	check(
		"detect is case-insensitive (GLM-4)",
		detectProviderType("GLM-4") === "glm",
	);
	check(
		"detect is case-insensitive (Claude-Sonnet)",
		detectProviderType("Claude-Sonnet") === "anthropic",
	);

	// ── modelCatalog: the cross-provider picker list (was entirely untested) ────
	// Concatenation of every provider list that currently has wired catalog models.
	// A regression that drops a provider's models or typos an id is invisible without pinning it.
	{
		process.env.SVELKA_DEV = "1";
		const cat = modelCatalog();
		delete process.env.SVELKA_DEV;
		check(
			"modelCatalog hides OAuth models unless SVELKA_DEV=1",
			!modelCatalog().includes("gpt-5.6-sol") && !modelCatalog().some((m) => m.startsWith("claude-code/")) && cat.includes("gpt-5.6-sol"),
		);
		// 3daa2fe9 deliberately removed the HF free endpoint. Keep the remaining
		// provider coverage and lock that removal instead of resurrecting it.
		// 107 -> 109: the evren gateway is now a wired provider and contributes two
		// catalog ids (evren/glm-5.3, evren/deepseek-v4-flash). The pin stays EXACT —
		// a dropped provider, a duplicate or a typo still changes the count — and the
		// two new ids are asserted by name below, so the bump cannot hide a loss
		// elsewhere in the list.
		// 109 -> 117: 109 (eski pin) + 2 (2026-09-26 gpt-6-sol/gpt-6-luna zenith
		// eklemesi, o bump atlanmisti) + 6 (2026-09-28 Ollama Eylul eklemeleri:
		// deepseek-v4.1-flash, laguna-s-2.1, laguna-xs.2, gpt-oss, granite4.1,
		// minicpm-v4.6) = 117.
		// 118 -> 121: +3 (2026-10-03 Experiential Labs gateway: glm-5.3-flash-abliterated,
		// glm-5.3-flash, glm-5.3). The pin stays EXACT and the three new ids are
		// asserted by name below, so the bump cannot hide a loss elsewhere.
		// 121 -> 124: +3 (2026-10-19 evren/qwen3.8-flash-next wiring ve ayni dalgadaki
		// iki evren id'si).
		// 124 -> 108: -16 (2026-10-24 ollama.com/api/chat canli probe'unda http 404/410
		// donen olu Ollama Cloud modelleri model-catalog.ts'ten silindi). Bu bir kayip
		// degil, kasitli temizlik: asagidaki 15 id'lik liste silinen id'leri pinliyor.
		// 108 -> 105: -2 (deepseek-v4-flash/:0731 emekliye ayrildi, ollama.com http
		// 410) -1 (evren/deepseek-v4-flash kaldi) +1 (Refuseless DeepSeek).
		// 115 -> 117: +2 (Refuseless GLM 5.3 + GLM 5.3 Flash abliterated).
		// 116 -> 117: +1 (NVIDIA NIM google/gemma-4-31b-it).
		// 117 -> 122: +5 tokenlab/ (AMD Token Lab, yerel proxy uzerinden).
		// 122 -> 126: +4 refuseless/abliterated-model-* (Abliteration AI,
		// api.abliteration.ai via tokenlab-proxy, 2026-11-20).
		// 126 -> 136: +10 ollama/ (Ollama Cloud yeni modeller, 2026-11-22).
		// 136 -> 137: +1 gemini-4-hydrogen (AI Studio free tier, 2026-11-2x).
		// 137 -> 127: 2026-12-01 frontier-only catalog cleanup. Picker'dan cikan
		// 10 legacy/kucuk giris: glm-5.2, deepseek-v4-pro, kimi-k2.6,
		// kimi-k2.7-code, minimax-m3, minimax-m2.7, nemotron-3.5-lightning,
		// gemma4, gpt-oss:120b, gpt-oss:20b.
		// deepseek.v3.2 zaten emekliye ayrilmisti; desktop mirror'indaki bayat kayit da silindi.
		// 128 -> 132: +4 refuseless nano abliterated (nano-qwen4-unc/-abl,
		// nano-glm-abl, nano-ds-abl via NanoGPT/tokenlab-proxy, live-verified
		// 2026-12-06) -> 135 after the frontier-only Ollama prune.
		// 136 -> 139: +3 more refuseless abliterated (deepseek-...-fast,
		// kimi-k3.1-pro-abliterated, qwen4-35b-abliterated; /v1/models + chat
		// 200 OK, 2026-12-12).
		check("modelCatalog contains 135 wired models", cat.length === 135);
		check(
			"modelCatalog lists all three Experiential gateway ids",
			cat.includes("experiential/glm-5.3-flash-abliterated") &&
				cat.includes("experiential/glm-5.3-flash") &&
				cat.includes("experiential/glm-5.3"),
		);
		check(
			"modelCatalog lists the live evren gateway id",
			cat.includes("evren/glm-5.3"),
		);
		check(
			"modelCatalog lists all three Refuseless abliterated models",
			cat.includes("refuseless/glm-5.3-abliterated") &&
				cat.includes("refuseless/glm-5.3-flash-abliterated") &&
				cat.includes("refuseless/deepseek-v4.1-flash-abliterated"),
		);
		check("modelCatalog omits the removed HF free endpoint", !cat.includes("deepseek-ai/DeepSeek-V4-Flash-0731"));
		check("native model display preserves its wire id", modelCatalogDisplayName("deepseek-v4-flash") === "deepseek-v4-flash");
		check("modelCatalog lists kimi-k3 (moonshot)", cat.includes("kimi-k3"));
		check(
			"modelCatalog lists ollama/kimi-k3 (Ollama Cloud, namespaced)",
			cat.includes("ollama/kimi-k3"),
		);
		check(
			"ollama/kimi-k3 detects as ollama, native kimi-k3 stays moonshot",
			detectProviderType("ollama/kimi-k3") === "ollama" &&
				detectProviderType("kimi-k3") === "moonshot",
		);
		check(
			"ollama namespace does not shadow native deepseek/glm ids",
			detectProviderType("ollama/deepseek-v4-pro") === "ollama" &&
				detectProviderType("deepseek-v4-pro") === "deepseek" &&
				detectProviderType("ollama/glm-5.2") === "ollama" &&
				detectProviderType("glm-5.2") === "glm",
		);
		check(
			"ollama config.model stays namespaced so re-resolve stays on ollama (not native z.ai/moonshot)",
			(() => {
				const { resolveProviderConfig } = require("../src/provider/index.ts");
				const c1 = resolveProviderConfig("ollama/glm-5.2", {
					explicit: true,
				});
				if (c1.model !== "ollama/glm-5.2" || c1.type !== "ollama") return false;
				const c2 = resolveProviderConfig(c1.model);
				return c2.type === "ollama";
			})(),
		);
		check(
			"ollamaWireModel strips namespace to bare endpoint id",
			(() => {
				const { ollamaWireModel } = require("../src/provider/ollama-wire.ts");
				return (
					ollamaWireModel("ollama/glm-5.2") === "glm-5.2" &&
					ollamaWireModel("glm-5.2") === "glm-5.2" &&
					ollamaWireModel("ollama/kimi-k3") === "kimi-k3"
				);
			})(),
		);
		check(
			"all 15 ollama catalog ids present (frontier-only set)",
			[
				"ollama/kimi-k3",
				"ollama/kimi-k3.1-pro",
				"ollama/glm-5.3",
				"ollama/glm-5.3-flash",
				"ollama/deepseek-v4.1-flash",
				"ollama/minimax-m3.1-flash",
				"ollama/mimo-v2.6-pro",
				"ollama/mimo-v2.6-flash",
				"ollama/nemotron-3-ultra",
				"ollama/nemotron-3-super",
				"ollama/mistral-large-4",
				"ollama/hy4",
				"ollama/muse-spark-open",
				"ollama/beam",
				"ollama/inkling-2-small",
			].every((m) => cat.includes(m)),
		);
		check(
			"dead Ollama Cloud ids stay removed (no cloud 404 resurrection)",
			[
				"ollama/qwen3.8",
				"ollama/muse-glimmer",
				"ollama/mistral-medium-3.5",
				"ollama/devstral",
				"ollama/glm-5.1",
				"ollama/qwen3.5:397b",
				"ollama/qwen3.8-flash-next",
				"ollama/ornith-1.5",
				"ollama/granite4.2",
				"ollama/qwen3.6",
				"ollama/ornith",
				"ollama/laguna-s-2.1",
				"ollama/laguna-xs.2",
				"ollama/gpt-oss",
				"ollama/granite4.1",
				"ollama/minicpm-v4.6",
			].every((m) => !cat.includes(m)),
		);
		check(
			"modelCatalog lists grok-4-5 (zenith resale)",
			cat.includes("grok-4-5"),
		);
		check("modelCatalog lists grok-4.5 (real xAI)", cat.includes("grok-4.5"));
		check("modelCatalog lists grok-4.3 (real xAI)", cat.includes("grok-4.3"));
		check(
			"modelCatalog lists grok-build-0.1 (real xAI)",
			cat.includes("grok-build-0.1"),
		);
		check(
			"modelCatalog lists Inkling (openrouter)",
			cat.includes("thinkingmachines/inkling"),
		);
		check(
			"modelCatalog lists a Gemini model",
			cat.includes("gemini-3.6-flash"),
		);
		check(
			"modelCatalog lists the newest stable Gemini flash",
			cat.includes("gemini-3.7-flash"),
		);
		check(
			"modelCatalog has no duplicate ids",
			new Set(cat).size === cat.length,
		);
		check(
			"modelCatalog lists the DeepSeek default",
			cat.includes("deepseek-v4-pro"),
		);
		check("modelCatalog lists a MiniMax model", cat.includes("MiniMax-M3"));
		check(
			"modelCatalog lists an Anthropic model",
			cat.includes("claude-opus-4-8"),
		);
		check("modelCatalog lists Opus 5", cat.includes("claude-opus-5"));
		check("modelCatalog lists a GLM 5.3 model", cat.includes("glm-5.3"));
		check(
			"modelCatalog lists an NVIDIA model",
			cat.includes("mistralai/ministral-14b-instruct-2512"),
		);
		check(
			"modelCatalog omits Cloudflare until a model is wired",
			!cat.some((m) => m.startsWith("@cf/")),
		);
	}
	check(
		"unknown model -> custom",
		detectProviderType("llama-3-70b") === "custom",
	);
	check("empty model -> custom", detectProviderType("") === "custom");
	// minimax is the ONLY provider with an exact-match clause (`=== "minimax"`)
	// alongside its "minimax-" prefix. A longer word that merely starts with
	// "minimax" but has no hyphen must NOT route to minimax; it falls through to
	// custom. A regression turning the exact clause into startsWith would mis-
	// route these.
	check(
		"'minimaxipro' is custom (the bare-minimax match is exact, not a prefix)",
		detectProviderType("minimaxipro") === "custom",
	);
	check(
		"'minimax2' is custom (no hyphen, not the exact id)",
		detectProviderType("minimax2") === "custom",
	);
	// The exact clause is still case-insensitive (it runs on the lowercased id),
	// unlike the prefix-only case checks above.
	check(
		"'MiniMax' (exact, uppercased) -> minimax",
		detectProviderType("MiniMax") === "minimax",
	);
	// OpenRouter slugs are vendor/model and MUST NOT be guessed (overlap every
	// vendor); they stay custom until SVELKA_PROVIDER=openrouter selects them.
	check(
		"openrouter slug not auto-detected (anthropic/...)",
		detectProviderType("anthropic/claude-3.5") === "custom",
	);
	check(
		"openrouter slug not auto-detected (openai/...)",
		detectProviderType("openai/gpt-4o") === "custom",
	);

	// ── SVELKA_PROVIDER override beats prefix detection ─────────────────────────
	{
		clearEnv();
		process.env.SVELKA_PROVIDER = "openrouter";
		const pc = resolveProviderConfig("anthropic/claude-3.5");
		check(
			"override: SVELKA_PROVIDER=openrouter wins over model id",
			pc.type === "openrouter",
		);
		check(
			"override: routes to openrouter base url",
			pc.baseUrl === "https://openrouter.ai/api/v1",
		);
	}

	// ── invalid override is ignored, falls back to detection (no crash) ─────────
	{
		clearEnv();
		process.env.SVELKA_PROVIDER = "not-a-provider";
		const pc = resolveProviderConfig("deepseek-v4-pro");
		check(
			"invalid override ignored -> falls back to detection",
			pc.type === "deepseek",
		);
	}

	// ── override whitespace/case tolerated ──────────────────────────────────────
	{
		clearEnv();
		process.env.SVELKA_PROVIDER = "  XAI  ";
		const pc = resolveProviderConfig("gpt-4o");
		check("override trims+lowercases (' XAI ' -> xai)", pc.type === "xai");
	}

	// ── key resolution per provider ─────────────────────────────────────────────
	{
		const keyCases: Array<[ProviderType, string, string]> = [
			["gemini", "GEMINI_API_KEY", "g-key"],
			["openrouter", "OPENROUTER_API_KEY", "or-key"],
			["moonshot", "MOONSHOT_API_KEY", "ms-key"],
			["glm", "ZAI_API_KEY", "z-key"],
			["nvidia", "NVIDIA_API_KEY", "nv-key"],
			["xai", "XAI_API_KEY", "xai-key"],
		];
		for (const [type, envVar, val] of keyCases) {
			clearEnv();
			process.env.SVELKA_PROVIDER = type;
			process.env[envVar] = val;
			const pc = resolveProviderConfig("some-model");
			check(`${type} reads ${envVar}`, pc.apiKey === val);
		}
	}

	// ── SVELKA_PROVIDER_KEY overrides every provider's key var ──────────────────
	{
		clearEnv();
		process.env.SVELKA_PROVIDER = "gemini";
		process.env.GEMINI_API_KEY = "should-be-ignored";
		process.env.SVELKA_PROVIDER_KEY = "universal-key";
		const pc = resolveProviderConfig("gemini-3.5-flash");
		check(
			"SVELKA_PROVIDER_KEY overrides provider-specific key",
			pc.apiKey === "universal-key",
		);
	}

	// ── missing key resolves to "" (not undefined; doctor/headless surface it) ──
	{
		clearEnv();
		process.env.SVELKA_PROVIDER = "moonshot";
		const pc = resolveProviderConfig("kimi-k2");
		check("missing key resolves to empty string (not crash)", pc.apiKey === "");
	}

	// ── base-URL defaults per provider ──────────────────────────────────────────
	{
		const urlCases: Array<[ProviderType, string]> = [
			["gemini", "https://generativelanguage.googleapis.com/v1beta/openai"],
			["openrouter", "https://openrouter.ai/api/v1"],
			["moonshot", "https://api.moonshot.ai/v1"],
			["glm", "https://api.z.ai/api/paas/v4"],
			["nvidia", "https://integrate.api.nvidia.com/v1"],
			["xai", "https://api.x.ai/v1"],
		];
		for (const [type, url] of urlCases) {
			clearEnv();
			process.env.SVELKA_PROVIDER = type;
			const pc = resolveProviderConfig("m");
			check(`${type} default base url`, pc.baseUrl === url);
		}
	}

	// ── per-provider base-URL env override ──────────────────────────────────────
	{
		clearEnv();
		process.env.SVELKA_PROVIDER = "nvidia";
		process.env.NVIDIA_BASE_URL = "http://localhost:9/v1";
		const pc = resolveProviderConfig("m");
		check(
			"NVIDIA_BASE_URL overrides the default",
			pc.baseUrl === "http://localhost:9/v1",
		);
	}

	// ── gateway mode applies ONLY to the anthropic provider ─────────────────────
	// The nakata.app gateway is an Anthropic proxy; every other provider keeps its
	// own endpoint so the selected model always talks to its native provider.
	{
		clearEnv();
		process.env.SVELKA_PROVIDER = "gemini";
		process.env.SVELKA_GATEWAY_BASE_URL = "https://gw.nakata.app/v1";
		const pc = resolveProviderConfig("gemini-3.5-flash");
		check(
			"gateway base url does NOT override a non-anthropic provider",
			pc.baseUrl !== "https://gw.nakata.app/v1",
		);
	}
	{
		clearEnv();
		process.env.SVELKA_GATEWAY_BASE_URL = "https://gw.nakata.app/v1";
		const pc = resolveProviderConfig("claude-sonnet-5");
		check(
			"gateway base url overrides the anthropic provider",
			pc.baseUrl === "https://gw.nakata.app/v1",
		);
	}

	// Stored auth alone must not opt inference into the gateway. Gateway routing is
	// now explicit via SVELKA_GATEWAY_BASE_URL, so this case verifies both providers
	// stay on their native endpoints when only auth.json exists.
	{
		clearEnv();
		const authDir = join(FAKE_HOME, ".svelka");
		mkdirSync(authDir, { recursive: true });
		writeFileSync(
			join(authDir, "auth.json"),
			JSON.stringify({ access_token: "pst_TEST_MULTIPROVIDER_TOKEN_DO_NOT_USE_IN_PRODUCTION", expires_at: 0 }),
			// GEN-065: loadTokens rejects auth.json wider than 0o600.
			{ mode: 0o600 },
		);
		const pc = resolveProviderConfig("gemini-3.5-flash");
		check(
			"stored pst_ token does NOT redirect a non-anthropic provider",
			pc.baseUrl !== "https://nakata.app/cli-v1",
		);
		const pc2 = resolveProviderConfig("claude-sonnet-5");
		// Login-only kurulumda (provider anahtari yok, sadece pst_ token var)
		// deepseek/anthropic BILEREK gateway'e yonlenir (656e9c9f, c510354b;
		// provider-routing.test.ts'teki uc test bu kontrati kilitler). Eski
		// "yonlenmez" beklentisi o davranistan once kalmaydi, guncellendi.
		check(
			"stored pst_ token redirects the anthropic provider through the gateway on login-only installs",
			pc2.baseUrl === "https://nakata.app/cli-v1",
		);
		rmSync(authDir, { recursive: true, force: true });
	}

	// ── createProvider returns an OpenAIProvider for every new type (no proxy) ──
	{
		const types: ProviderType[] = [
			"gemini",
			"openrouter",
			"moonshot",
			"glm",
			"nvidia",
			"xai",
		];
		for (const type of types) {
			const p = createProvider({
				type,
				apiKey: "k",
				baseUrl: "http://localhost:1",
				model: "m",
			});
			check(
				`createProvider(${type}) -> OpenAIProvider`,
				unwrapConcurrencyLimit(p) instanceof OpenAIProvider,
			);
			check(`createProvider(${type}) carries the model`, p.model === "m");
		}
	}

	clearEnv();
	console.error(`\nsmoke-multiprovider: ${pass} passed, ${fail} failed`);
}

try {
	main();
} finally {
	restoreEnv();
	process.env.HOME = REAL_HOME;
	if (REAL_RUNTIME_HOME === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = REAL_RUNTIME_HOME;
	rmSync(FAKE_HOME, { recursive: true, force: true });
}
// process.exitCode, not process.exit(): under the test runner stderr is a pipe,
// and an immediate exit can drop buffered writes — which is why failing gate runs
// reported "2 failed" while no FAIL line ever reached the log.
process.exitCode = fail === 0 ? 0 : 1;
