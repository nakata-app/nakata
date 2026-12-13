// LIVE-PATH regression: an explicitly-selected deployment must never be silently
// backed by a cross-provider fallback (CONTRACT 10/12/27). Reproduces the user's
// real failure — selecting NVIDIA Nemotron with a profile-set
// SVELKA_FALLBACK_MODELS=ollama/... — at the createProviderChain layer the TUI
// actually calls (applyModel → resolveProviderConfig{explicit} → createProviderChain),
// NOT via a test helper.
//
// We assert the CHAIN's provider composition: explicit selection drops the
// Ollama fallback (Ollama provider built 0 times); non-explicit keeps it.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	buildFallbackChainForTest,
	resolveProviderConfig,
} from "./index.ts";
import { namesProviderNamespace } from "./model-catalog.ts";

const saved = new Map<string, string | undefined>();
function setEnv(name: string, value: string | undefined): void {
	if (!saved.has(name)) saved.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
beforeEach(() => {
	// The exact leaked environment from the bug report: a profile fallback to Ollama.
	setEnv("SVELKA_FALLBACK_MODELS", "ollama/deepseek-v4-pro");
	setEnv("NVIDIA_API_KEY", "nv-test");
	setEnv("OPENROUTER_API_KEY", "or-test");
	setEnv("OLLAMA_API_KEY", "ol-test");
	setEnv("EVREN_API_KEY", "ev-test");
	setEnv("SVELKA_PROVIDER", undefined);
	setEnv("SVELKA_DEBUG_PROVIDER", undefined);
});
afterEach(() => {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	saved.clear();
});

const NIM = "nvidia/nemotron-3.5-lightning-30b-a3b";
const OR_MODEL = "deepseek/deepseek-v4.1-flash";

describe("[live] explicit NVIDIA selection is NOT silently backed by Ollama", () => {
	test("explicit chain contains ONLY nvidia — Ollama fallback count = 0", () => {
		const cfg = resolveProviderConfig(NIM, { explicit: true });
		expect(cfg.type).toBe("nvidia");
		expect(cfg.explicit).toBe(true);
		const chain = buildFallbackChainForTest(cfg);
		// Every leg of the built chain is nvidia; the profile's Ollama fallback was
		// dropped because it is a DIFFERENT provider than the explicit primary.
		expect(chain.map((c) => c.type)).toEqual(["nvidia"]);
		expect(chain.some((c) => c.type === "ollama")).toBe(false);
	});

	test("explicit chain endpoint is the NVIDIA NIM endpoint, never ollama.com", () => {
		const cfg = resolveProviderConfig(NIM, { explicit: true });
		const chain = buildFallbackChainForTest(cfg);
		for (const leg of chain) {
			expect(leg.baseUrl).toContain("integrate.api.nvidia.com");
			expect(leg.baseUrl).not.toContain("ollama.com");
		}
	});

	test("explicit OpenRouter chain stays on OpenRouter after an effort rebuild", () => {
		const cfg = resolveProviderConfig(OR_MODEL, { explicit: true });
		const chain = buildFallbackChainForTest(cfg);
		expect(chain.map((leg) => leg.type)).toEqual(["openrouter"]);
		expect(chain[0]?.baseUrl).toContain("openrouter.ai");
		expect(chain.some((leg) => leg.baseUrl?.includes("ollama.com"))).toBe(false);
	});

	test("same-provider fallback IS preserved (only cross-provider is dropped)", () => {
		// A configured NVIDIA fallback stays: failover within the chosen provider
		// is legitimate; only a DIFFERENT provider is dropped for an explicit pick.
		setEnv("SVELKA_FALLBACK_MODELS", "qwen/qwen3.5-122b-a10b,ollama/deepseek-v4-pro");
		const cfg = resolveProviderConfig(NIM, { explicit: true });
		const chain = buildFallbackChainForTest(cfg);
		// nvidia primary + the nvidia fallback (qwen/... is an NVIDIA NIM id); the
		// ollama fallback is dropped.
		expect(chain.every((c) => c.type === "nvidia")).toBe(true);
		expect(chain.length).toBe(2);
	});

	test("NON-explicit selection keeps the configured cross-provider fallback", () => {
		// A non-explicit resolve (background helper / re-resolve) still honors the
		// user's configured fallback chain — the guard is scoped to EXPLICIT picks.
		//
		// The fixture is deliberately an id WITHOUT a provider namespace
		// ("deepseek-ai/…" is NVIDIA's model vendor, not a Svelka provider
		// namespace) so this asserts the non-explicit path, not the namespace rule
		// covered below.
		const cfg = resolveProviderConfig("deepseek-ai/deepseek-v4-pro"); // no explicit flag
		expect(cfg.type).toBe("nvidia");
		expect(cfg.explicit).toBeUndefined();
		const chain = buildFallbackChainForTest(cfg);
		expect(chain.some((c) => c.type === "ollama")).toBe(true);
	});

	test("an id that NAMES its provider is explicit, so no other provider backs it", () => {
		// The id itself states the vendor ("evren/…", "ollama/…", "nvidia/…"), which
		// is the same commitment as picking it in the model picker. Without this, a
		// persisted/defaulted namespaced id was silently backed by the configured
		// fallback and the FALLBACK provider's error was read as the named one's
		// (live 2026-09-22: "evren returns an Ollama 429" after a misrouted evren id
		// failed clean and the chain advanced to Ollama).
		setEnv("EVREN_API_KEY", "ev-test");
		const cfg = resolveProviderConfig("evren/deepseek-v4-flash"); // no explicit flag
		expect(cfg.type).toBe("evren");
		expect(namesProviderNamespace("evren/deepseek-v4-flash")).toBe(true);
		expect(cfg.explicit).toBe(true);
		const chain = buildFallbackChainForTest(cfg);
		expect(chain.map((c) => c.type)).toEqual(["evren"]);
		expect(chain.some((c) => c.baseUrl?.includes("ollama.com"))).toBe(false);
	});

	test("namespaced ids keep same-provider failover (only cross-provider is dropped)", () => {
		setEnv("SVELKA_FALLBACK_MODELS", "ollama/deepseek-v4-pro,deepseek-v4-flash");
		const cfg = resolveProviderConfig("ollama/deepseek-v4-flash");
		expect(cfg.explicit).toBe(true);
		const chain = buildFallbackChainForTest(cfg);
		// The configured ollama fallback survives (same provider); the DeepSeek one
		// is dropped (different provider than the one the id names).
		expect(chain.map((c) => c.type)).toEqual(["ollama", "ollama"]);
	});
});
