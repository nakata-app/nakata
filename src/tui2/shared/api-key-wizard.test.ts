import { describe, expect, test } from "bun:test";
import type { ProviderConfig } from "../../types/core.ts";
import {
	ONBOARDING_PROVIDERS,
	shouldShowApiKeyWizard,
} from "./ApiKeyWizard.ts";

describe("ApiKeyWizard", () => {
	test("ONBOARDING_PROVIDERS includes OpenRouter, DeepSeek, Anthropic, OpenAI, Ollama", () => {
		const ids = ONBOARDING_PROVIDERS.map((p) => p.id);
		expect(ids).toContain("openrouter");
		expect(ids).toContain("deepseek");
		expect(ids).toContain("anthropic");
		expect(ids).toContain("openai");
		expect(ids).toContain("ollama");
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
});
