import { describe, expect, test } from "bun:test";
import {
	INITIAL_STATE,
	type ParsedKey,
	parseMultipleKeypresses,
} from "../../termio/parse-keypress.ts";
import type { ProviderConfig } from "../../types/core.ts";
import {
	createApiKeyWizardState,
	ONBOARDING_PROVIDERS,
	pickPreferredLocalOllamaModel,
	probeLocalOllama,
	renderApiKeyWizard,
	shouldShowApiKeyWizard,
	stepApiKeyWizard,
} from "./ApiKeyWizard.ts";

function parseEnterKey(): ParsedKey {
	const [inputs] = parseMultipleKeypresses(INITIAL_STATE, "\r");
	const key = inputs.find((i): i is ParsedKey => i.kind === "key");
	if (!key) throw new Error("Expected ParsedKey for Enter");
	return key;
}

describe("ApiKeyWizard", () => {
	test("ONBOARDING_PROVIDERS includes OpenRouter, DeepSeek, Anthropic, OpenAI, Ollama, Gemini", () => {
		const ids = ONBOARDING_PROVIDERS.map((p) => p.id);
		expect(ids).toContain("openrouter");
		expect(ids).toContain("deepseek");
		expect(ids).toContain("anthropic");
		expect(ids).toContain("openai");
		expect(ids).toContain("ollama");
		expect(ids).toContain("gemini");
	});

	test("shouldShowApiKeyWizard returns false when not a TTY", () => {
		const config: ProviderConfig = {
			type: "deepseek",
			model: "deepseek-chat",
			apiKey: "",
		};
		expect(
			shouldShowApiKeyWizard(
				config,
				{},
				{ isTTY: false },
				{ isTTY: true },
			),
		).toBe(false);
		expect(
			shouldShowApiKeyWizard(
				config,
				{},
				{ isTTY: true },
				{ isTTY: false },
			),
		).toBe(false);
	});

	test("shouldShowApiKeyWizard returns false in CI or skip onboarding env", () => {
		const config: ProviderConfig = {
			type: "deepseek",
			model: "deepseek-chat",
			apiKey: "",
		};
		expect(
			shouldShowApiKeyWizard(
				config,
				{ CI: "true" },
				{ isTTY: true },
				{ isTTY: true },
			),
		).toBe(false);
		expect(
			shouldShowApiKeyWizard(
				config,
				{ NAKATA_SKIP_ONBOARDING: "1" },
				{ isTTY: true },
				{ isTTY: true },
			),
		).toBe(false);
	});

	test("shouldShowApiKeyWizard returns false when credentials already exist", () => {
		const config: ProviderConfig = {
			type: "openrouter",
			model: "deepseek-chat",
			apiKey: "sk-or-v1-valid-key",
		};
		expect(
			shouldShowApiKeyWizard(
				config,
				{},
				{ isTTY: true },
				{ isTTY: true },
			),
		).toBe(false);
	});

	test("shouldShowApiKeyWizard returns false when local Ollama is configured", () => {
		const config: ProviderConfig = {
			type: "ollama",
			model: "qwen2.5-coder",
			apiKey: "",
			baseUrl: "http://localhost:11434",
		};
		expect(
			shouldShowApiKeyWizard(
				config,
				{},
				{ isTTY: true },
				{ isTTY: true },
			),
		).toBe(false);
	});

	test("shouldShowApiKeyWizard returns true when unconfigured and in interactive TTY", () => {
		const config: ProviderConfig = {
			type: "deepseek",
			model: "deepseek-chat",
			apiKey: "",
		};
		expect(
			shouldShowApiKeyWizard(
				config,
				{},
				{ isTTY: true },
				{ isTTY: true },
			),
		).toBe(true);
	});

	test("pickPreferredLocalOllamaModel filters :cloud and prioritizes coding models", () => {
		expect(
			pickPreferredLocalOllamaModel([
				{ name: "glm-5.4:cloud" },
				{ name: "llama3.2:latest" },
				{ name: "qwen2.5-coder:7b" },
			]),
		).toBe("ollama/qwen2.5-coder:7b");
		expect(pickPreferredLocalOllamaModel([{ name: "glm-5.4:cloud" }])).toBeUndefined();
	});

	test("probeLocalOllama detects running daemon models and handles offline cleanly", async () => {
		const live = await probeLocalOllama({
			base: "http://localhost:11434",
			fetchImpl: async () => ({
				ok: true,
				text: async () =>
					JSON.stringify({
						models: [
							{ name: "deepseek-v4.1-flash:cloud" },
							{ name: "qwen2.5-coder:7b" },
							{ name: "llama3.2:latest" },
						],
					}),
			}),
		});
		expect(live).toEqual({
			base: "http://localhost:11434",
			models: ["llama3.2:latest", "qwen2.5-coder:7b"],
			recommendedModel: "ollama/qwen2.5-coder:7b",
		});

		const offline = await probeLocalOllama({
			base: "http://localhost:11434",
			fetchImpl: async () => {
				throw new Error("ECONNREFUSED");
			},
		});
		expect(offline).toBeNull();
	});

	test("pre-selects detected local Ollama and accepts one-Enter setup", () => {
		const detected = {
			base: "http://localhost:11434",
			models: ["qwen2.5-coder:7b"],
			recommendedModel: "ollama/qwen2.5-coder:7b",
		};
		const state = createApiKeyWizardState(detected);
		expect(renderApiKeyWizard(state, 100).join("\n")).toContain(
			"running (1 local model: qwen2.5-coder:7b)",
		);
		const step = stepApiKeyWizard(state, parseEnterKey());
		expect(step).toEqual({
			kind: "done",
			result: {
				provider: "ollama",
				model: "ollama/qwen2.5-coder:7b",
				ollamaBase: "http://localhost:11434",
			},
		});
	});
});
