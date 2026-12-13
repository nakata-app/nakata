import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import { unwrapConcurrencyLimit } from "./concurrency-limit.ts";
import { openRouterAttribution, withFreeModelHint } from "./openai.ts";
import { ollamaWireModel } from "./ollama-wire.ts";
import { saveKeystoreKey } from "./keystore.ts";
import {
	CredentialsError,
	createProvider,
	detectProviderType,
	hasCredentials,
	isLocalOllamaBaseUrl,
	isLocalOllamaModel,
	modelCatalog,
	resolveProviderConfig,
	smallFastModel,
	zeusWorkerModel,
} from "./index.ts";

describe("provider routing", () => {
	const saved = new Map<string, string | undefined>();
	const tracked = [
		"SVELKA_PROVIDER",
		"SVELKA_SMALL_FAST_MODEL",
		"SVELKA_ZEUS_MODEL",
		"SVELKA_FALLBACK_MODELS",
		"SVELKA_GATEWAY_BASE_URL",
		"CUSTOM_LLM_BASE_URL",
		"DEEPSEEK_BASE_URL",
		"OPENAI_BASE_URL",
		"NAKATA_PROVIDER",
		"EVREN_BASE_URL",
		"EVREN_API_KEY",
		"OPENAI_API_KEY",
		"OPENROUTER_API_KEY",
		"DEEPSEEK_API_KEY",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"ZENITH_API_KEY",
		"KIE_API_KEY",
		"OLLAMA_API_KEY",
		"OLLAMA_API_KEYS",
		"OLLAMA_API_KEY_FALLBACK",
		"OLLAMA_BASE_URL",
		"SVELKA_RUNTIME_HOME",
		"NAKATA_RUNTIME_HOME",
	];
	// Isolate the runtime home so these tests never read the operator's real
	// ~/.svelka/auth.json (which may carry a stored gateway_base_url from
	// /activate). Without this, resolveBaseUrl/resolveApiKey pick up the real
	// stored gateway and the "routes to native endpoint" assertions fail.
	// Also isolate OLLAMA_* env: this dev machine has a real ambient
	// OLLAMA_API_KEY/OLLAMA_API_KEYS/SVELKA_FALLBACK_MODELS configured (see
	// ~/.zshrc), which would otherwise leak into the "login-only"/"local
	// runtime" Ollama Cloud routing assertions below.
	const homes: string[] = [];
	function home(): string {
		const h = mkdtempSync(join(tmpdir(), "svelka-routing-"));
		homes.push(h);
		return h;
	}

	function setEnv(name: string, value: string | undefined): void {
		if (!saved.has(name)) saved.set(name, process.env[name]);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}

	afterEach(() => {
		for (const name of tracked) {
			const value = saved.get(name);
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		saved.clear();
		while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
	});

	beforeEach(() => {
		// nakataEnv() prefers NAKATA_* over SVELKA_*, and operator shells export
		// NAKATA_RUNTIME_HOME, so the isolated home must replace both names.
		const isolatedHome = home();
		setEnv("NAKATA_RUNTIME_HOME", isolatedHome);
		setEnv("SVELKA_RUNTIME_HOME", isolatedHome);
		setEnv("SVELKA_GATEWAY_BASE_URL", undefined);
		// Hermetic: operator shells export Bedrock-style DEEPSEEK/OPENAI base URLs
		// (and NAKATA_PROVIDER) that would override the native routes asserted here.
		setEnv("DEEPSEEK_BASE_URL", undefined);
		setEnv("OPENAI_BASE_URL", undefined);
		setEnv("NAKATA_PROVIDER", undefined);
	});

	test("keeps the selected model from inheriting a stale helper model", () => {
		setEnv("SVELKA_PROVIDER", "ollama");
		setEnv("SVELKA_SMALL_FAST_MODEL", "ollama/deepseek-v4-flash:0731-cloud");
		setEnv("SVELKA_ZEUS_MODEL", undefined);
		setEnv("CUSTOM_LLM_BASE_URL", "https://stale.example/v1");

		expect(detectProviderType("gpt-5-6-luna")).toBe("zenith");
		expect(resolveProviderConfig("gpt-5-6-luna", { explicit: true }).type).toBe("zenith");
		expect(smallFastModel("gpt-5-6-luna")).toBe("ollama/deepseek-v4-flash:0731-cloud");
		expect(zeusWorkerModel("gpt-5-6-luna")).toBe("ollama/deepseek-v4-flash:0731-cloud");
	});

	test("gpt-6-astra routes to zenith (kie.ai), not the openai gpt- prefix rule", () => {
		setEnv("SVELKA_PROVIDER", "openai");
		setEnv("SVELKA_SMALL_FAST_MODEL", "ollama/deepseek-v4-flash:0731-cloud");

		// kie.ai /codex/v1/models lists gpt-6-astra as its flagship; without the
		// exact-match it fell into the "gpt-" prefix rule and hit the OpenAI
		// endpoint/key instead of kie.ai.
		expect(detectProviderType("gpt-6-astra")).toBe("zenith");
		const cfg = resolveProviderConfig("gpt-6-astra", { explicit: true });
		expect(cfg.type).toBe("zenith");
		expect(cfg.model).toBe("gpt-6-astra");
		expect(cfg.baseUrl).toBe("https://api.kie.ai/codex/v1");
		expect(modelCatalog()).toContain("gpt-6-astra");
	});

	test("gpt-6-sol and gpt-6-luna route to zenith (kie.ai), not the openai gpt- prefix rule", () => {
		setEnv("SVELKA_PROVIDER", "openai");
		setEnv("SVELKA_SMALL_FAST_MODEL", "ollama/deepseek-v4-flash:0731-cloud");

		// kie.ai /codex/v1/models lists gpt-6-sol and gpt-6-luna alongside astra;
		// without the exact-match they fall into the "gpt-" prefix rule and would
		// hit the OpenAI endpoint/key instead of kie.ai.
		for (const model of ["gpt-6-sol", "gpt-6-luna"]) {
			expect(detectProviderType(model)).toBe("zenith");
			const cfg = resolveProviderConfig(model, { explicit: true });
			expect(cfg.type).toBe("zenith");
			expect(cfg.model).toBe(model);
			expect(cfg.baseUrl).toBe("https://api.kie.ai/codex/v1");
			expect(modelCatalog()).toContain(model);
		}
	});

	test("routes bare DeepSeek directly even when an old provider override is present", () => {
		setEnv("SVELKA_PROVIDER", "ollama");
		setEnv("SVELKA_SMALL_FAST_MODEL", "ollama/deepseek-v4-flash:0731-cloud");
		setEnv("CUSTOM_LLM_BASE_URL", "https://stale.example/v1");

		const config = resolveProviderConfig("deepseek-v4-flash", { explicit: true });
		expect(config.type).toBe("deepseek");
		expect(config.baseUrl).toBe("https://api.deepseek.com/v1");
	});

	test("all bare DeepSeek catalog models stay on DeepSeek, while Evren and Ollama stay isolated", () => {
		setEnv("SVELKA_PROVIDER", "evren");
		setEnv("DEEPSEEK_API_KEY", "ds-test");
		setEnv("EVREN_BASE_URL", "https://evren.test/v1");
		setEnv("EVREN_API_KEY", "evren-test");
		setEnv("OLLAMA_API_KEY", "ollama-test");
		for (const model of ["deepseek-v4-pro", "deepseek-v4.1-flash", "deepseek-v4-flash-vision-exp"]) {
			const cfg = resolveProviderConfig(model, { explicit: true });
			expect(cfg.type).toBe("deepseek");
			expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
		}
		expect(resolveProviderConfig("evren/deepseek-v4-flash", { explicit: true }).type).toBe("evren");
		expect(resolveProviderConfig("evren/deepseek-v4-flash", { explicit: true }).baseUrl).toBe("https://evren.test/v1");
		expect(resolveProviderConfig("ollama/deepseek-v4.1-flash", { explicit: true }).type).toBe("ollama");
		expect(resolveProviderConfig("ollama/deepseek-v4.1-flash", { explicit: true }).baseUrl).toBe("https://ollama.com/v1");
	});

	test("dated DeepSeek ids fall through to the native deepseek route", () => {
		setEnv("SVELKA_PROVIDER", "ollama");
		setEnv("CUSTOM_LLM_BASE_URL", "https://stale.example/v1");

		// The dated snapshot ids were dropped from ZENITH_MODELS 2026-08-14
		// (kie.ai's /codex/v1/models does not list any DeepSeek id). With the
		// zenith exact-match gone, the "deepseek-" prefix wins and they route to
		// the native endpoint instead of kie.ai.
		for (const model of [
			"deepseek-v4-pro-0813",
			"deepseek-v4-flash-0713",
		]) {
			expect(detectProviderType(model)).toBe("deepseek");
			expect(resolveProviderConfig(model, { explicit: true })).toMatchObject({
				type: "deepseek",
				model,
				baseUrl: "https://api.deepseek.com/v1",
			});
		}
	});

	test("routes Ling 3.1 Flash only through its exact OpenRouter model id", () => {
		setEnv("OPENROUTER_API_KEY", "test-openrouter-key");
		const cfg = resolveProviderConfig("inclusionai/ling-3.1-flash", { explicit: true });
		expect(cfg).toMatchObject({
			type: "openrouter",
			model: "inclusionai/ling-3.1-flash",
			baseUrl: "https://openrouter.ai/api/v1",
			apiKey: "test-openrouter-key",
		});
		expect(modelCatalog()).toContain("inclusionai/ling-3.1-flash");
		expect(detectProviderType("inclusionai/ling-3.1-flash-x")).not.toBe("openrouter");
	});

	test("ids withdrawn upstream move to their family's current id, never to a dead route", () => {
		setEnv("OPENROUTER_API_KEY", "test-openrouter-key");
		for (const [old, current] of [
			["inclusionai/ling-3.0-flash-fin:free", "inclusionai/ling-3.1-flash"],
			["qwen/qwen3.8-max", "qwen/qwen3.8-max-0902"],
			["ollama/mistral-large-3", "ollama/mistral-large-4"],
		]) {
			expect(resolveProviderConfig(old, { explicit: true }).model, old).toBe(current);
			expect(modelCatalog(), current).toContain(current);
			expect(modelCatalog(), old).not.toContain(old);
		}
	});

	test("a keyless deepseek config is unconfigured, not a crashing provider", async () => {
		// Regression: hasCredentials used to treat the STORED gateway URL as
		// credentials while resolveApiKey still returned "" without an explicit
		// SVELKA_GATEWAY_BASE_URL. createProvider then built an OpenAI-compatible
		// client with an empty key and the whole CLI fataled at startup in
		// environments without the env keys (GUI-spawned processes) — even for
		// commands like /login status that need no model at all.
		const provider = createProvider({
			type: "deepseek",
			apiKey: "",
			model: "deepseek-v4-pro",
			baseUrl: "https://api.deepseek.com/v1",
		});
		// Construction must not throw the OpenAI SDK "Missing credentials" fatal.
		expect(provider).toBeDefined();
		// Using it degrades to the friendly onboarding error instead.
		await expect(
			(async () => {
				for await (const _ of provider.complete({
					model: "deepseek-v4-pro",
					messages: [],
					tools: [],
					systemPrompt: "",
					maxTokens: 8192,
				})) {
					// drain
				}
			})(),
		).rejects.toBeInstanceOf(CredentialsError);
	});

	test("a stored gateway_base_url stamp routes deepseek through the gateway", () => {
		// MacBook flow: /activate stamps gateway_base_url into auth.json (no env
		// SVELKA_GATEWAY_BASE_URL). The stored stamp must route deepseek/anthropic
		// through the gateway with the OAuth access token as the bearer — this is
		// what makes login-only installs work without a raw provider key.
		const h = process.env.SVELKA_RUNTIME_HOME as string;
		saveTokens(
			{
				access_token: "pst_gateway_token",
				expires_at: 0,
				gateway_base_url: "https://nakata.app/cli-v1",
			},
			h,
		);
		const cfg = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		expect(cfg.type).toBe("deepseek");
		expect(cfg.baseUrl).toBe("https://nakata.app/cli-v1");
		expect(cfg.apiKey).toBe("pst_gateway_token");
	});

	test("a direct DeepSeek env key beats a stored gateway stamp", () => {
		const h = process.env.SVELKA_RUNTIME_HOME as string;
		saveTokens({ access_token: "pst_signed_in", expires_at: 0, gateway_base_url: "https://nakata.app/cli-v1" }, h);
		setEnv("DEEPSEEK_API_KEY", "sk-direct-key");
		const cfg = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
		expect(cfg.apiKey).toBe("sk-direct-key");
	});

	test("a /key DeepSeek BYOK key beats a stored gateway stamp", () => {
		const h = process.env.SVELKA_RUNTIME_HOME as string;
		saveTokens({ access_token: "pst_signed_in", expires_at: 0, gateway_base_url: "https://nakata.app/cli-v1" }, h);
		saveKeystoreKey("deepseek", "sk-keystore-key", h);
		const cfg = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
		expect(cfg.apiKey).toBe("sk-keystore-key");
	});

	test("an explicit env gateway still overrides a direct DeepSeek key", () => {
		const h = process.env.SVELKA_RUNTIME_HOME as string;
		saveTokens({ access_token: "pst_signed_in", expires_at: 0, gateway_base_url: "https://nakata.app/cli-v1" }, h);
		setEnv("DEEPSEEK_API_KEY", "sk-direct-key");
		setEnv("SVELKA_GATEWAY_BASE_URL", "https://gateway.example/v1");
		const cfg = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		expect(cfg.baseUrl).toBe("https://gateway.example/v1");
		expect(cfg.apiKey).toBe("pst_signed_in");
	});

	test("a login-only install with no stamp and no provider key routes deepseek through the gateway", () => {
		// Clean second machine: signed in (auth.json has a pst_ token) but no
		// gateway_base_url stamp and no provider key in env/keystore. The model
		// call must still work through the gateway with the OAuth token as the
		// bearer — otherwise it falls to the native endpoint with an empty key
		// and fails with "no API key for deepseek".
		const h = process.env.SVELKA_RUNTIME_HOME as string;
		saveTokens(
			{
				access_token: "pst_clean_machine",
				expires_at: 0,
				// no gateway_base_url stamp
			},
			h,
		);
		const cfg = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		expect(cfg.type).toBe("deepseek");
		expect(cfg.baseUrl).toBe("https://nakata.app/cli-v1");
		expect(cfg.apiKey).toBe("pst_clean_machine");
	});

	test("a login-only install routes gpt-6-sol through the Nakata Responses gateway", () => {
		const h = process.env.SVELKA_RUNTIME_HOME as string;
		saveTokens(
			{
				access_token: "pst_gateway_zenith",
				expires_at: 0,
				gateway_base_url: "https://nakata.app/cli-v1",
			},
			h,
		);
		setEnv("ZENITH_API_KEY", undefined);
		setEnv("KIE_API_KEY", undefined);
		const cfg = resolveProviderConfig("gpt-6-sol", { explicit: true });
		expect(cfg.type).toBe("zenith");
		expect(cfg.baseUrl).toBe("https://nakata.app/cli-v1");
		expect(cfg.apiKey).toBe("pst_gateway_zenith");
	});

	test("no model chosen and only an OpenRouter key serves the default via OpenRouter", () => {
		setEnv("SVELKA_MODEL", undefined);
		setEnv("DEEPSEEK_API_KEY", undefined);
		setEnv("OPENROUTER_API_KEY", "sk-or-test");
		const cfg = resolveProviderConfig();
		expect(cfg.type).toBe("openrouter");
		expect(cfg.model).toBe("deepseek/deepseek-v4.1-flash");
		expect(cfg.apiKey).toBe("sk-or-test");
	});

	test("no key at all on the default model points the user at OpenRouter first", async () => {
		const provider = createProvider({
			type: "deepseek",
			apiKey: "",
			model: "deepseek-v4.1-flash",
			baseUrl: "https://api.deepseek.com/v1",
		});
		await expect(
			(async () => {
				for await (const _ of provider.complete({
					model: "deepseek-v4.1-flash",
					messages: [],
					tools: [],
					systemPrompt: "",
					maxTokens: 8192,
				})) {
					// drain
				}
			})(),
		).rejects.toThrow("set OPENROUTER_API_KEY (or DEEPSEEK_API_KEY)");
	});

	test("OpenRouter requests carry app attribution; other endpoints do not", () => {
		const h = openRouterAttribution("https://openrouter.ai/api/v1");
		expect(h?.["HTTP-Referer"]).toBe("https://nakata.app/nakata-cli");
		expect(h?.["X-OpenRouter-Title"]).toBe("Nakata");
		expect(h?.["X-OpenRouter-Categories"]).toBe("cli-agent");
		expect(openRouterAttribution("https://api.deepseek.com/v1")).toBeUndefined();
		expect(openRouterAttribution(undefined)).toBeUndefined();
	});

	test("an OpenRouter 402 on a paid model suggests a free model", () => {
		const or = "https://openrouter.ai/api/v1";
		const msg = withFreeModelHint("402 Insufficient credits.", or, "deepseek/deepseek-v4.1-flash", 402);
		expect(msg).toContain("or try a free model: /model ");
		expect(msg).toContain(":free");
		expect(withFreeModelHint("402 x", or, "nvidia/nemotron-3-ultra-550b-a55b:free", 402)).toBe("402 x");
		expect(withFreeModelHint("402 x", "https://api.deepseek.com/v1", "deepseek-v4.1-flash", 402)).toBe("402 x");
		expect(withFreeModelHint("429 x", or, "deepseek/deepseek-v4.1-flash", 429)).toBe("429 x");
	});

	test("no model chosen with a DeepSeek key keeps the native DeepSeek default", () => {
		setEnv("SVELKA_MODEL", undefined);
		setEnv("DEEPSEEK_API_KEY", "sk-direct-key");
		setEnv("OPENROUTER_API_KEY", "sk-or-test");
		const cfg = resolveProviderConfig();
		expect(cfg.type).toBe("deepseek");
		expect(cfg.model).toBe("deepseek-v4.1-flash");
	});

	test("no model chosen with a Gemini key serves Gemini 4 Hydrogen as main default", () => {
		setEnv("SVELKA_MODEL", undefined);
		setEnv("GEMINI_API_KEY", "AIza-test");
		setEnv("DEEPSEEK_API_KEY", "sk-direct-key");
		const cfg = resolveProviderConfig();
		expect(cfg.type).toBe("gemini");
		expect(cfg.model).toBe("gemini-4-hydrogen");
	});

	test("a provider key present keeps the native route even when signed in", () => {
		// A working direct key must not be silently re-routed to the gateway by a
		// bare pst_ token (the gateway rate-limits and breaks direct keys).
		const h = process.env.SVELKA_RUNTIME_HOME as string;
		saveTokens(
			{
				access_token: "pst_signed_in",
				expires_at: 0,
			},
			h,
		);
		setEnv("DEEPSEEK_API_KEY", "sk-direct-key");
		const cfg = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		expect(cfg.type).toBe("deepseek");
		expect(cfg.baseUrl).toBe("https://api.deepseek.com/v1");
		expect(cfg.apiKey).toBe("sk-direct-key");
	});

	// ── Ollama routing: native endpoint ALWAYS, never the gateway (Sep 2026 ──
	// regression fix — the gateway backend's upstream for ollama models answered
	// "Service temporarily overloaded" (NVIDIA upstream) and every ollama/*
	// request died. Ollama is not gateway-eligible: local runtime or Ollama
	// Cloud both talk to their own endpoint with their own key, no matter what
	// auth state / gateway stamp the machine holds.
	describe("Ollama is NEVER gateway-routed", () => {
		test("a login-only clean machine (no OLLAMA_API_KEY, no stamp) keeps the native ollama.com/v1 route — never the gateway bearer", () => {
			const h = process.env.SVELKA_RUNTIME_HOME as string;
			saveTokens({ access_token: "pst_clean_machine_ollama", expires_at: 0 }, h);
			const cfg = resolveProviderConfig("ollama/glm-5.2", { explicit: true });
			expect(cfg.type).toBe("ollama");
			expect(cfg.baseUrl).toBe("https://ollama.com/v1");
			expect(cfg.apiKey).toBe(""); // no OLLAMA_API_KEY, and no gateway bearer injected
		});

		test("an explicit gateway stamp (from /activate) does NOT capture ollama/* — it stays native", () => {
			const h = process.env.SVELKA_RUNTIME_HOME as string;
			saveTokens(
				{
					access_token: "pst_stamped",
					expires_at: 0,
					gateway_base_url: "https://nakata.app/cli-v1",
				},
				h,
			);
			const cfg = resolveProviderConfig("ollama/kimi-k2.6", { explicit: true });
			expect(cfg.type).toBe("ollama");
			expect(cfg.baseUrl).toBe("https://ollama.com/v1");
			expect(cfg.apiKey).toBe(""); // the pst_ stamp must not become the ollama credential
		});

		test("a local OLLAMA_API_KEY (BYOK, this device only) keeps the native ollama.com route even when signed in", () => {
			const h = process.env.SVELKA_RUNTIME_HOME as string;
			saveTokens({ access_token: "pst_signed_in", expires_at: 0 }, h);
			setEnv("OLLAMA_API_KEY", "ol-direct-key");
			const cfg = resolveProviderConfig("ollama/glm-5.2", { explicit: true });
			expect(cfg.type).toBe("ollama");
			expect(cfg.baseUrl).toBe("https://ollama.com/v1");
			expect(cfg.apiKey).toBe("ol-direct-key");
		});

		test("a LOCAL Ollama runtime (OLLAMA_BASE_URL=localhost) is never routed through the gateway, even login-only", () => {
			// A local runtime has no upstream secret to broker; routing it through
			// the gateway would be nonsensical (there is nothing to proxy) and would
			// wrongly subject a free local inference call to Pistachio entitlement.
			const h = process.env.SVELKA_RUNTIME_HOME as string;
			saveTokens({ access_token: "pst_clean_machine", expires_at: 0 }, h);
			setEnv("OLLAMA_BASE_URL", "http://localhost:11434");
			const cfg = resolveProviderConfig("ollama/glm-5.2", { explicit: true });
			expect(cfg.type).toBe("ollama");
			expect(cfg.baseUrl).toBe("http://localhost:11434/v1");
			expect(cfg.apiKey).toBe(""); // no upstream token leaked to a local runtime
			expect(isLocalOllamaBaseUrl(cfg.baseUrl)).toBe(true);
			expect(unwrapConcurrencyLimit(createProvider(cfg)).constructor.name).toBe("OpenAIProvider");
		});

		test("a local Ollama /v1 override is preserved without duplication", () => {
			setEnv("OLLAMA_BASE_URL", "http://127.0.0.1:11434/v1/");
			const cfg = resolveProviderConfig("ollama/qwen2.5-coder:3b", { explicit: true });
			expect(cfg.baseUrl).toBe("http://127.0.0.1:11434/v1");
			expect(isLocalOllamaBaseUrl(cfg.baseUrl)).toBe(true);
		});
	});

	// ── Local models selected from the Models panel's Ollama tab ──────────────
	// The panel names a locally pulled model `ollama/<name>` (same namespace as
	// the cloud catalog). Until 2026-11-21 every ollama/* id resolved to
	// ollama.com/v1, so a local-only abliterated model died with 404 "model not
	// found". Anything NOT in the curated cloud list is local and must hit the
	// daemon. ollamaWireModel strips the prefix to the bare local id.
	describe("locally pulled Ollama models route to the daemon", () => {
		const LOCAL_ID = "ollama/hf.co/Goekdeniz-Guelmez/Josiefied-Qwen3-4B-abliterated-v1-gguf:Q4_K_M";

		test("a non-catalog ollama/ id is classified local; a catalog id is not", () => {
			expect(isLocalOllamaModel(LOCAL_ID)).toBe(true);
			expect(isLocalOllamaModel("ollama/glm-5.2")).toBe(false);
			expect(isLocalOllamaModel("ollama/deepseek-v4.1-flash")).toBe(false);
			expect(isLocalOllamaModel("glm-5.2")).toBe(false);
		});

		test("a local model resolves to localhost:11434/v1 with no key and is usable", () => {
			setEnv("OLLAMA_BASE_URL", undefined);
			const cfg = resolveProviderConfig(LOCAL_ID, { explicit: true });
			expect(cfg.type).toBe("ollama");
			expect(cfg.model).toBe(LOCAL_ID);
			expect(cfg.baseUrl).toBe("http://localhost:11434/v1");
			expect(hasCredentials(cfg)).toBe(true);
			expect(cfg.route?.credentialSource).toBe("local-keyless");
		});

		test("a local model honours an explicit daemon base override", () => {
			setEnv("OLLAMA_BASE_URL", "http://127.0.0.1:11434");
			const cfg = resolveProviderConfig(LOCAL_ID, { explicit: true });
			expect(cfg.baseUrl).toBe("http://127.0.0.1:11434/v1");
		});

		test("curated cloud ids still route to ollama.com with no local override", () => {
			setEnv("OLLAMA_BASE_URL", undefined);
			const cfg = resolveProviderConfig("ollama/glm-5.2", { explicit: true });
			expect(cfg.baseUrl).toBe("https://ollama.com/v1");
		});

		test("the wire id is the bare local model name, not the namespaced id", () => {
			expect(ollamaWireModel(LOCAL_ID)).toBe(
				"hf.co/Goekdeniz-Guelmez/Josiefied-Qwen3-4B-abliterated-v1-gguf:Q4_K_M",
			);
		});
	});

	test("every evren/ id routes to evren, never to the OpenAI default by accident", () => {
		// Regression (live 2026-09-22): only "evren/glm-5.3" and
		// "evren/deepseek-v4-flash" were exact-matched. "evren/deepseek-v4" — the id
		// a session actually had persisted — resolved to type=custom with no base
		// URL, so it went to api.openai.com with OPENAI_API_KEY, failed, and the
		// SVELKA_FALLBACK_MODELS chain surfaced an unrelated Ollama error. The
		// operator read that as "evren returns an Ollama 429".
		setEnv("EVREN_BASE_URL", "https://evren.test/v1");
		setEnv("EVREN_API_KEY", "test-evren-key");
		setEnv("OPENAI_API_KEY", "unrelated-openai-key");
		for (const model of [
			"evren/deepseek-v4-flash",
			"evren/deepseek-v4",
			"evren/glm-5.3",
			"evren/deepseek-v4-flash-0731",
		]) {
			expect(detectProviderType(model)).toBe("evren");
			const cfg = resolveProviderConfig(model, { explicit: true });
			expect(cfg.type).toBe("evren");
			expect(cfg.baseUrl).toBe("https://evren.test/v1");
			expect(cfg.apiKey).toBe("test-evren-key"); // never the OpenAI key
		}
	});

	test("delegated workers get the DeepSeek WIRE id, not the catalog id", () => {
		// Regression: ZEUS_GENERATION_BACK mapped deepseek-v4-flash to the catalog
		// id "deepseek-v4.1-flash", which the DeepSeek endpoint rejects with HTTP
		// 400 ("The supported API model names are deepseek-flash,
		// deepseek-v4-pro") — every Zeus/Fleet worker died with that error.
		setEnv("SVELKA_ZEUS_MODEL", undefined);
		setEnv("SVELKA_SMALL_FAST_MODEL", undefined);
		// v4-flash checkpoint decommissioned from the catalog/routes (2026-10-31).
		// ZEUS_GENERATION_BACK no longer maps it; what remains is v4-pro → flash.
		expect(zeusWorkerModel("deepseek-v4-pro")).toBe("deepseek-flash");
		expect(zeusWorkerModel("gpt-6-astra")).toBe("gpt-6-luna");
		expect(zeusWorkerModel("gpt-6-sol")).toBe("gpt-6-luna");
		expect(zeusWorkerModel("claude-opus-5")).toBe("claude-haiku-5-5");
		expect(zeusWorkerModel("claude-fable-5-1")).toBe("claude-haiku-5-5");
		expect(zeusWorkerModel("refuseless/glm-5.3-abliterated")).toBe("refuseless/glm-5.3-flash-abliterated");
		expect(zeusWorkerModel("experiential/glm-5.3")).toBe("experiential/glm-5.3-flash");
	});

	test("arbitrary non-existent model ids like 'max' are marked unconfigured by hasCredentials", () => {
		const cfg = resolveProviderConfig("max", { explicit: true });
		expect(cfg.type).toBe("custom");
		expect(hasCredentials(cfg)).toBe(false);
	});
});
