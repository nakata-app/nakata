import { expect, test } from "bun:test";
import { isLocalOllamaModel } from "./index.ts";
import { openAICompatibleWireModel, OLLAMA_MODEL_IDS, ollamaWireModel } from "./ollama-wire.ts";

test("OpenAI-compatible endpoints receive bare Ollama and Groq model ids", () => {
	expect(openAICompatibleWireModel("ollama/glm-5.3")).toBe("glm-5.3");
	expect(openAICompatibleWireModel("ollama/glm-5.2")).toBe("glm-5.2");
	expect(openAICompatibleWireModel("groq/openai/gpt-oss-120b")).toBe(
		"openai/gpt-oss-120b",
	);
	expect(openAICompatibleWireModel("groq/llama-3.3-70b-versatile")).toBe(
		"llama-3.3-70b-versatile",
	);
	expect(openAICompatibleWireModel("openai/gpt-5.5")).toBe("openai/gpt-5.5");
});

test("evren catalog ids strip the gateway namespace before the wire", () => {
	// Live 2026-09-23: evren-llmapi answers "evren/glm-5.3" with 404
	// model_not_found (suggested_models ["glm-5.3"]); the bare id returns 200.
	expect(openAICompatibleWireModel("evren/glm-5.3")).toBe("glm-5.3");
	expect(openAICompatibleWireModel("evren/deepseek-v4-flash")).toBe(
		"deepseek-v4-flash",
	);
	// The bare id must stay untouched (double-stripping safety).
	expect(openAICompatibleWireModel("glm-5.3")).toBe("glm-5.3");
});

test("curated Ollama catalog ids map to their bare endpoint ids", () => {
	// 2026-10-24: 404/410 ölü cloud modelleri (qwen3.8, muse-glimmer, devstral,
	// glm-5.1, qwen3.5:397b, ornith*, granite4.*, gpt-oss, laguna*, minicpm-v4.6,
	// qwen3.6, qwen3.8-flash-next, mistral-medium-3.5) OLLAMA_MODEL_IDS'ten
	// silindi; assertion'ları da kaldırıldı. Kalan canlı/tutulan id'ler:
	expect(ollamaWireModel("ollama/nemotron-3.5-lightning")).toBe(
		"nemotron-3.5-lightning",
	);
	expect(ollamaWireModel("ollama/kimi-k2.6")).toBe("kimi-k2.6");
	expect(ollamaWireModel("ollama/minimax-m3")).toBe("minimax-m3");
	expect(ollamaWireModel("ollama/minimax-m2.7")).toBe("minimax-m2.7");
	expect(ollamaWireModel("ollama/mistral-large-3")).toBe("mistral-large-3:675b");
	expect(ollamaWireModel("ollama/mistral-large-4")).toBe("mistral-large-4");
	expect(ollamaWireModel("ollama/glm-5.3-flash")).toBe("glm-5.3-flash");
	expect(ollamaWireModel("ollama/gemma4")).toBe("gemma4");
	// Yerel VLM'ler: namespaced id'ler bare endpoint id'sine gider.
	expect(ollamaWireModel("ollama/qwen2.5vl")).toBe("qwen2.5vl");
	expect(ollamaWireModel("ollama/moondream")).toBe("moondream");
	// deepseek-v4.1-flash yalnız :cloud etiketiyle mevcut (bare manifest yok,
	// canlı doğrulandı 2026-10-05) — bare id endpoint'te "model not found" döner.
	expect(ollamaWireModel("ollama/deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash:cloud");
	// Silinen bir id artık fallback (prefix-strip) ile çözülür, haritada değil:
	expect(ollamaWireModel("ollama/qwen3.8")).toBe("qwen3.8");
});

test("curated Ollama ids are unique and non-Ollama ids pass through", () => {
	const ids = Object.keys(OLLAMA_MODEL_IDS);
	expect(new Set(ids).size).toBe(ids.length);
	expect(ollamaWireModel("deepseek-v4-pro")).toBe("deepseek-v4-pro");
	expect(ollamaWireModel("glm-5.2")).toBe("glm-5.2");
});

// Experiential Labs (api.experientiallabs.ai) namespaces its catalog ids but
// serves the bare id, the same shape as evren. Without the strip the request
// 404s with model_not_found, so this is the wiring that makes the provider
// actually reach the gateway (verified live 2026-10-03).
test("Experiential catalog ids reach the gateway as bare model ids", () => {
	expect(openAICompatibleWireModel("experiential/glm-5.3")).toBe("glm-5.3");
	expect(openAICompatibleWireModel("experiential/glm-5.3-flash")).toBe("glm-5.3-flash");
	expect(openAICompatibleWireModel("experiential/glm-5.3-flash-abliterated")).toBe(
		"glm-5.3-flash-abliterated",
	);
	// evren keeps working, and a native id that merely mentions a namespace
	// must not be rewritten.
	expect(openAICompatibleWireModel("evren/glm-5.3")).toBe("glm-5.3");
	expect(openAICompatibleWireModel("glm-5.3")).toBe("glm-5.3");
	expect(openAICompatibleWireModel("openai/gpt-oss-120b")).toBe("openai/gpt-oss-120b");
});

test("Refuseless catalog ids reach the gateway as bare model ids", () => {
	expect(openAICompatibleWireModel("refuseless/glm-5.3-abliterated")).toBe("glm-5.3-abliterated");
	expect(openAICompatibleWireModel("refuseless/glm-5.3-flash-abliterated")).toBe("glm-5.3-flash-abliterated");
	expect(openAICompatibleWireModel("refuseless/deepseek-v4.1-flash-abliterated")).toBe("deepseek-v4.1-flash-abliterated");
});

test(":cloud tagged Ollama ids route to Ollama Cloud (never misclassified as local GGUF)", () => {
	expect(isLocalOllamaModel("ollama/glm-5.3-flash:cloud")).toBe(false);
	expect(isLocalOllamaModel("ollama/deepseek-v4-pro:cloud")).toBe(false);
	expect(isLocalOllamaModel("ollama/deepseek-v4.1-flash:cloud")).toBe(false);
	expect(isLocalOllamaModel("ollama/qwen3:0.6b")).toBe(true);
	expect(ollamaWireModel("ollama/glm-5.3-flash:cloud")).toBe("glm-5.3-flash");
	expect(ollamaWireModel("ollama/deepseek-v4.1-flash:cloud")).toBe("deepseek-v4.1-flash:cloud");
});
