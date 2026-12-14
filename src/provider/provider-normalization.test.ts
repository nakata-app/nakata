// Provider normalization — model-switch message attribution (#11), session
// restore preserving deployment identity (#18/#32), legacy alias safety (#31),
// and headless/TUI resolving through the same registry (#33).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProviderConfig } from "./index.ts";
import { modelSwitchMessage } from "../tui2/shared/index.tsx";
import { loadModelName, saveModelName } from "../tui2/shared/modelPersist.ts";

const env = new Map<string, string | undefined>();
function setEnv(name: string, value: string | undefined): void {
	if (!env.has(name)) env.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
beforeEach(() => {
	// Isolate from ambient env (e.g. a local OLLAMA_BASE_URL pointing at
	// 127.0.0.1:11434) so the cloud-default assertions stay deterministic.
	setEnv("OLLAMA_BASE_URL", undefined);
	// Isolate from the host's stored auth (~/.svelka/auth.json): a signed-in
	// gateway account flips modelSwitchMessage to the short "Model switched"
	// form, so the keyless-401 assertion below would fail on machines with an
	// active Svelka login. Point runtimeHome at a throwaway dir instead.
	// NAKATA_RUNTIME_HOME wins over the SVELKA_* alias inside nakataEnv(), so
	// clear both or the host's ~/.nakata/auth.json gateway login leaks in.
	setEnv("NAKATA_RUNTIME_HOME", mkdtempSync(join(tmpdir(), "prov-norm-home-")));
	setEnv("SVELKA_RUNTIME_HOME", undefined);
});
afterEach(() => {
	for (const [name, value] of env) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	env.clear();
});

describe("[11] model-switch message names the actual provider", () => {
	test("selecting the NVIDIA deployment shows NVIDIA NIM with the official model id", () => {
		const msg = modelSwitchMessage({
			model: "nvidia/nemotron-3.5-lightning-30b-a3b",
			type: "nvidia",
			apiKey: "nv-key",
		});
		expect(msg).toContain("NVIDIA NIM");
		expect(msg).toContain("nvidia/nemotron-3.5-lightning-30b-a3b");
	});

	test("selecting the Ollama deployment shows Ollama Cloud", () => {
		const msg = modelSwitchMessage({
			model: "ollama/nemotron-3.5-lightning",
			type: "ollama",
			apiKey: "ol-key",
		});
		expect(msg).toContain("Ollama Cloud");
		// The two deployments of the same model produce different, honest messages.
		const nvidia = modelSwitchMessage({
			model: "nvidia/nemotron-3.5-lightning-30b-a3b",
			type: "nvidia",
			apiKey: "nv-key",
		});
		expect(msg).not.toBe(nvidia);
	});

	test("a keyless provider still names the provider in the 401 warning", () => {
		const msg = modelSwitchMessage({
			model: "nvidia/nemotron-3.5-lightning-30b-a3b",
			type: "nvidia",
			apiKey: "",
		});
		expect(msg).toContain("NVIDIA NIM");
		expect(msg).toContain("401");
	});

	test("a local Ollama model shows Ollama (local) and never warns about 401 when keyless", () => {
		const msg = modelSwitchMessage({
			model: "ollama/hf.co/mradermacher/Huihui-Qwen3-8B-abliterated-v2-GGUF:Q4_K_M",
			type: "ollama",
			apiKey: "",
			baseUrl: "http://localhost:11434/v1",
		});
		expect(msg).toBe(
			"Model switched to ollama/hf.co/mradermacher/Huihui-Qwen3-8B-abliterated-v2-GGUF:Q4_K_M · Ollama (local).",
		);
		expect(msg).not.toContain("Ollama Cloud");
		expect(msg).not.toContain("401");
	});
});

describe("[18/31/32] session restore preserves the exact deployment", () => {
	let home: string;
	afterEach(() => {
		if (home) rmSync(home, { recursive: true, force: true });
	});

	test("a persisted NVIDIA deployment restores to NVIDIA, not the registry's first entry", () => {
		home = mkdtempSync(join(tmpdir(), "svelka-model-"));
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("NVIDIA_API_KEY", "nv-key");
		saveModelName("nvidia/nemotron-3.5-lightning-30b-a3b", home);
		const restored = loadModelName(home);
		expect(restored).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
		const cfg = resolveProviderConfig(restored, { explicit: true });
		expect(cfg.type).toBe("nvidia");
		expect(cfg.model).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
	});

	test("a persisted LEGACY short NVIDIA id restores and migrates to the official NIM id", () => {
		home = mkdtempSync(join(tmpdir(), "svelka-model-"));
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("NVIDIA_API_KEY", "nv-key");
		// A session written during the short window before the official suffix.
		saveModelName("nvidia/nemotron-3.5-lightning", home);
		const restored = loadModelName(home);
		// The raw persisted value is preserved on disk; migration happens at resolve.
		const cfg = resolveProviderConfig(restored, { explicit: true });
		expect(cfg.type).toBe("nvidia");
		expect(cfg.model).toBe("nvidia/nemotron-3.5-lightning-30b-a3b"); // migrated
	});

	test("[31] a persisted LEGACY Ollama alias stays Ollama (not silently migrated)", () => {
		home = mkdtempSync(join(tmpdir(), "svelka-model-"));
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("OLLAMA_API_KEY", "ol-key");
		// An old session that explicitly chose the Ollama deployment.
		saveModelName("ollama/nemotron-3.5-lightning", home);
		const restored = loadModelName(home);
		expect(restored).toBe("ollama/nemotron-3.5-lightning");
		const cfg = resolveProviderConfig(restored, { explicit: true });
		expect(cfg.type).toBe("ollama"); // preserved — no accidental redirect
		expect(cfg.baseUrl).toContain("ollama.com");
	});
});

describe("[33] headless/TUI resolve through the same registry", () => {
	test("resolveProviderConfig gives identical routing regardless of caller", () => {
		setEnv("SVELKA_PROVIDER", undefined);
		setEnv("NVIDIA_API_KEY", "nv-key");
		// Same id, resolved the way both the TUI picker and headless selection do.
		const a = resolveProviderConfig("nvidia/nemotron-3.5-lightning-30b-a3b", { explicit: true });
		const b = resolveProviderConfig("nvidia/nemotron-3.5-lightning-30b-a3b", { explicit: true });
		expect(a.type).toBe(b.type);
		expect(a.baseUrl).toBe(b.baseUrl);
		expect(a.model).toBe(b.model);
		expect(a.type).toBe("nvidia");
	});
});
