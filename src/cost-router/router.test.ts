import { describe, expect, test } from "bun:test";
import { detectProviderType } from "../provider/model-catalog.ts";
import { estimateModelCost, lookupModelPrice } from "./pricing.ts";
import { modelsForProvider } from "./router.ts";

describe("cost router candidate filtering", () => {
	test("keeps matching priced candidates", () => {
		expect(modelsForProvider([
			"deepseek-v4-pro",
			"gpt-5.4-mini",
			"deepseek-v4.1-flash",
		], "deepseek")).toEqual([
			"deepseek-v4-pro",
			"deepseek-v4.1-flash",
		]);
	});

	test("keeps authentication families separate", () => {
		expect(modelsForProvider([
			"gpt-5.6-sol",
			"gpt-5.4-mini",
			"gpt-5.5",
		], "oauth")).toEqual([
			"gpt-5.6-sol",
			"gpt-5.5",
		]);
	});

	test("drops unpriced candidates", () => {
		expect(modelsForProvider([
			"unknown-fixture-model",
			"gemini-3.6-flash",
		], "gemini")).toEqual(["gemini-3.6-flash"]);
	});

	test("prices GPT-5.6 Luna on its OpenAI API route", () => {
		expect(detectProviderType("gpt-5.6-luna")).toBe("openai");
		expect(modelsForProvider(["gpt-5.6-luna"], "openai")).toEqual([
			"gpt-5.6-luna",
		]);
		expect(lookupModelPrice("gpt-5.6-luna", "openai")).toMatchObject({
			provider: "openai",
			input: 0.2,
			output: 1.2,
			cacheHit: 0.02,
			cacheMiss: 0.2,
		});
		expect(estimateModelCost("gpt-5.6-luna", 100_000, 10_000, "openai")).toBeCloseTo(0.032);
	});

	test("distinguishes Ollama Cloud's known zero-cost route from an unknown price", () => {
		expect(lookupModelPrice("ollama/glm-5.3", "ollama")).toMatchObject({
			provider: "ollama",
			input: 0,
			output: 0,
		});
		expect(estimateModelCost("ollama/glm-5.3", 100_000, 10_000, "ollama")).toBe(0);
		expect(lookupModelPrice("ollama/unknown", "ollama")).toBeUndefined();
	});
});
