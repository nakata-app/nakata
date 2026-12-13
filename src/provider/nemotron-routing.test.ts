// PROVIDER REGISTRY NORMALIZATION — the mandatory Nemotron regression plus the
// same-model/two-provider, no-silent-fallback, and error-attribution contracts.
//
// The original bug: selecting NVIDIA Nemotron routed to Ollama (429 Ollama Cloud
// quota) because the only Nemotron registration was "ollama/nemotron-3.5-lightning".
// These tests assert deployment identity at the resolveProviderConfig boundary —
// the single place a model id turns into (provider type, endpoint, credential) —
// using the real registry, no paid calls.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canonicalModelId,
	detectProviderType,
	modelCatalog,
	providerDisplayLabel,
	resolveProviderConfig,
	resolveFallbackConfigs,
} from "./index.ts";

describe("provider registry normalization — Nemotron", () => {
	const saved = new Map<string, string | undefined>();
	const tracked = [
		"SVELKA_PROVIDER",
		"SVELKA_FALLBACK_MODELS",
		"NVIDIA_API_KEY",
		"OLLAMA_API_KEYS",
		"OLLAMA_API_KEY",
		"NVIDIA_BASE_URL",
		"OLLAMA_BASE_URL",
		"SVELKA_DEBUG_PROVIDER",
		"SVELKA_RUNTIME_HOME",
		"SVELKA_GATEWAY_BASE_URL",
	];
	// Isolate the runtime home so these tests never read the operator's real
	// ~/.svelka/auth.json. Ollama is never gateway-eligible (native endpoint
	// only, Sep 2026 regression fix), but a real stamped gateway_base_url on
	// the dev machine must still not leak into the "routes to ollama.com"
	// assertions below (see provider-routing.test.ts, which isolates for the
	// same reason).
	const homes: string[] = [];
	function home(): string {
		const h = mkdtempSync(join(tmpdir(), "svelka-nemotron-"));
		homes.push(h);
		return h;
	}
	function setEnv(name: string, value: string | undefined): void {
		if (!saved.has(name)) saved.set(name, process.env[name]);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	beforeEach(() => {
		// Isolate from ambient env (e.g. a local OLLAMA_BASE_URL pointing at
		// 127.0.0.1:11434) so the cloud-default assertions stay deterministic.
		for (const name of tracked) setEnv(name, undefined);
		setEnv("SVELKA_RUNTIME_HOME", home());
	});
	afterEach(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		saved.clear();
		while (homes.length) rmSync(homes.pop() as string, { recursive: true, force: true });
	});

	// The official NVIDIA Build / NIM deployment id (size suffix "-30b-a3b").
	const NIM = "nvidia/nemotron-3.5-lightning-30b-a3b";

	// ── [25] MANDATORY Nemotron regression ────────────────────────────────
	test("[25] selecting NVIDIA Nemotron routes to NVIDIA NIM with the official model id, NOT Ollama", () => {
		setEnv("SVELKA_PROVIDER", undefined); // no stale override
		setEnv("NVIDIA_API_KEY", "nv-key");
		const cfg = resolveProviderConfig(NIM, { explicit: true });
		expect(cfg.type).toBe("nvidia"); // NOT "ollama"
		expect(cfg.baseUrl).toContain("integrate.api.nvidia.com");
		expect(cfg.baseUrl).not.toContain("ollama.com");
		expect(cfg.model).toBe(NIM); // official NIM model id
		expect(cfg.apiKey).toBe("nv-key"); // NVIDIA credential, not OLLAMA
	});

	test("[25] the official NVIDIA Nemotron deployment exists in the catalog", () => {
		expect(modelCatalog()).toContain(NIM);
		expect(detectProviderType(NIM)).toBe("nvidia");
	});

	// ── [26] same model, two providers, zero ambiguity ────────────────────
	test("[26] Nemotron on Ollama routes to Ollama; on NVIDIA routes to NVIDIA", () => {
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("NVIDIA_API_KEY", "nv-key");
		setEnv("OLLAMA_API_KEY", "ol-key");

		const ollama = resolveProviderConfig("ollama/nemotron-3.5-lightning", {
			explicit: true,
		});
		expect(ollama.type).toBe("ollama");
		expect(ollama.baseUrl).toContain("ollama.com");
		expect(ollama.apiKey).toBe("ol-key");

		const nvidia = resolveProviderConfig(NIM, { explicit: true });
		expect(nvidia.type).toBe("nvidia");
		expect(nvidia.baseUrl).toContain("integrate.api.nvidia.com");
		expect(nvidia.model).toBe(NIM);
		expect(nvidia.apiKey).toBe("nv-key");

		// The two deployments never share a credential or endpoint.
		expect(nvidia.apiKey).not.toBe(ollama.apiKey);
		expect(nvidia.baseUrl).not.toBe(ollama.baseUrl);
	});

	// ── [17/35] the explicit Ollama deployment must stay Ollama ────────────
	test("[17/35] an explicitly chosen Ollama Nemotron is NOT redirected to NVIDIA", () => {
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("OLLAMA_API_KEY", "ol-key");
		const cfg = resolveProviderConfig("ollama/nemotron-3.5-lightning", {
			explicit: true,
		});
		expect(cfg.type).toBe("ollama"); // preserved, not over-migrated
	});

	// ── [27] no silent cross-provider fallback ────────────────────────────
	test("[27] with no fallback configured, there is no fallback chain at all", () => {
		setEnv("SVELKA_FALLBACK_MODELS", undefined);
		expect(resolveFallbackConfigs(NIM)).toEqual([]);
	});

	test("[27] an explicit fallback chain derives each provider from its OWN id", () => {
		// Fallback exists ONLY when explicitly configured, and each entry's
		// provider comes from its own id — never a silent Ollama substitution.
		setEnv("NVIDIA_API_KEY", "nv-key");
		setEnv("OLLAMA_API_KEY", "ol-key");
		setEnv("SVELKA_FALLBACK_MODELS", "ollama/nemotron-3.5-lightning");
		const chain = resolveFallbackConfigs(NIM);
		expect(chain).toHaveLength(1);
		expect(chain[0].type).toBe("ollama"); // explicit, configured, visible
		expect(chain[0].baseUrl).toContain("ollama.com");
	});

	// ── [13/29] error attribution names the real provider ─────────────────
	test("[13/29] provider label distinguishes NVIDIA NIM from Ollama Cloud", () => {
		expect(providerDisplayLabel("nvidia")).toBe("NVIDIA NIM");
		expect(providerDisplayLabel("ollama")).toBe("Ollama Cloud");
		// The same model on two providers yields two distinct attributions.
		const a = providerDisplayLabel(detectProviderType(NIM));
		const b = providerDisplayLabel(detectProviderType("ollama/nemotron-3.5-lightning"));
		expect(a).toBe("NVIDIA NIM");
		expect(b).toBe("Ollama Cloud");
		expect(a).not.toBe(b);
	});

	// ── [8/34] Ollama means Ollama only — not "any open-weight model" ──────
	test("[8] a bare open-weight id is NOT assumed to be Ollama", () => {
		// "qwen3.8" without the ollama/ prefix must not resolve to ollama just
		// because Ollama happens to host a qwen model.
		setEnv("SVELKA_PROVIDER", undefined);
		expect(detectProviderType("qwen3.8")).not.toBe("ollama");
		// Only the explicit ollama/ namespace routes to Ollama.
		expect(detectProviderType("ollama/qwen3.8")).toBe("ollama");
	});

	// ── legacy id migration — short-suffix NVIDIA id → official NIM id ──────
	test("a legacy nvidia/nemotron-3.5-lightning id migrates to the official NIM id", () => {
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("NVIDIA_API_KEY", "nv-key");
		expect(canonicalModelId("nvidia/nemotron-3.5-lightning")).toBe(NIM);
		// Resolving the legacy id lands on the official NIM deployment.
		const cfg = resolveProviderConfig("nvidia/nemotron-3.5-lightning", {
			explicit: true,
		});
		expect(cfg.type).toBe("nvidia");
		expect(cfg.model).toBe(NIM); // migrated, not the short alias
		expect(cfg.baseUrl).toContain("integrate.api.nvidia.com");
	});

	test("the Ollama Nemotron id is NEVER migrated to NVIDIA", () => {
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("OLLAMA_API_KEY", "ol-key");
		// canonicalModelId must leave the Ollama deployment id untouched.
		expect(canonicalModelId("ollama/nemotron-3.5-lightning")).toBe(
			"ollama/nemotron-3.5-lightning",
		);
		const cfg = resolveProviderConfig("ollama/nemotron-3.5-lightning", {
			explicit: true,
		});
		expect(cfg.type).toBe("ollama"); // stays Ollama
		expect(cfg.model).toBe("ollama/nemotron-3.5-lightning"); // id preserved
		expect(cfg.baseUrl).toContain("ollama.com");
	});

	// ── [24] observability — diagnosable routing, no secret leakage ─────────
	test("[24] SVELKA_DEBUG_PROVIDER traces model→provider→endpoint without the API key", () => {
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("SVELKA_DEBUG_PROVIDER", "1");
		setEnv("NVIDIA_API_KEY", "super-secret-nv-key");
		const chunks: string[] = [];
		const orig = process.stderr.write.bind(process.stderr);
		(process.stderr as any).write = (s: string) => {
			chunks.push(String(s));
			return true;
		};
		try {
			resolveProviderConfig(NIM, { explicit: true });
		} finally {
			(process.stderr as any).write = orig;
		}
		const trace = chunks.join("");
		expect(trace).toContain("provider=nvidia");
		expect(trace).toContain("integrate.api.nvidia.com");
		expect(trace).toContain("apiKey=present");
		// The actual secret must NEVER appear.
		expect(trace).not.toContain("super-secret-nv-key");
	});
});
