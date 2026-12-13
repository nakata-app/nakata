// Ollama Cloud catalog ids are namespaced "ollama/<model>" so they can be told
// apart from same-named native routes (e.g. native "glm-5.2" -> z.ai, native
// "kimi-k3" -> moonshot). config.model keeps the namespaced id everywhere so
// re-resolution (fallback chain, /effort rebuild, model-state re-resolve) routes
// it back to the "ollama" provider instead of the native one. The bare id the
// Ollama endpoint expects is derived only at the request boundary, here.

/** Bare Ollama endpoint id for each namespaced catalog id. Kept explicit (not
 *  just prefix-stripping) so a future id whose bare name differs from its
 *  namespaced tail can be remapped in one place. */
export const OLLAMA_MODEL_IDS: Record<string, string> = {
	"ollama/kimi-k3": "kimi-k3",
	"ollama/kimi-k2.7-code": "kimi-k2.7-code",
	"ollama/glm-5.3": "glm-5.3",
	"ollama/glm-5.4": "glm-5.4:cloud",
	"ollama/glm-5.2": "glm-5.2",
	"ollama/deepseek-v4-pro": "deepseek-v4-pro",
	// deepseek-v4.1-flash yalnız :cloud etiketiyle mevcut: bare/:latest manifest'i
	// yok (/api/pull "file does not exist"; :cloud canlı doğrulandı 2026-10-05).
	// Eski flash sürümü (:0731) 2026-09-25'te emekliye ayrıldı (http 410).
	"ollama/deepseek-v4.1-flash": "deepseek-v4.1-flash:cloud",
	"ollama/nemotron-3.5-lightning": "nemotron-3.5-lightning",
	"ollama/kimi-k2.6": "kimi-k2.6",
	"ollama/minimax-m3": "minimax-m3",
	"ollama/minimax-m2.7": "minimax-m2.7",
	"ollama/mistral-large-4": "mistral-large-4",
	"ollama/mistral-large-3": "mistral-large-3:675b",
	// Etiketli id'ler (örn. :675b) açıkça tutulur; bare id'ler fallback ile de
	// çözülür ama okunurluk için listede kalır.
	"ollama/glm-5.3-flash": "glm-5.3-flash",
	"ollama/gemma4": "gemma4",
	// 2026-11-22: Ollama Cloud'un yeni modelleri. Bare id'ler canlı probe'da 200
	// (POST ollama.com/api/chat); :cloud varyantı da aynı cevabı veriyor.
	"ollama/nemotron-3-ultra": "nemotron-3-ultra",
	"ollama/nemotron-3-super": "nemotron-3-super",
	"ollama/kimi-k3.1-pro": "kimi-k3.1-pro",
	"ollama/minimax-m3.1-flash": "minimax-m3.1-flash",
	"ollama/mimo-v2.6-pro": "mimo-v2.6-pro",
	"ollama/mimo-v2.6-flash": "mimo-v2.6-flash",
	"ollama/inkling-2-small": "inkling-2-small",
	"ollama/muse-spark-open": "muse-spark-open",
	"ollama/beam": "beam",
	"ollama/hy4": "hy4",
	// Yerel VLM'ler (ollama.com/library vision kataloğu): kullanıcının kendi
	// makinesinde `ollama pull` ile çektiği küçük vision modelleri. Namespaced
	// id'ler catalog'dan seçilebilir ve wire'a bare id gider.
	"ollama/qwen2.5vl": "qwen2.5vl",
	"ollama/moondream": "moondream",
};

/** Map a namespaced Ollama id ("ollama/glm-5.2") to the bare model id the Ollama
 *  endpoint expects ("glm-5.2"). Non-Ollama ids pass through unchanged. */
export function ollamaWireModel(model: string): string {
	if (!model.startsWith("ollama/")) return model;
	if (model in OLLAMA_MODEL_IDS) return OLLAMA_MODEL_IDS[model]!;
	if (model.endsWith(":cloud")) {
		const base = model.slice(0, -":cloud".length);
		if (base in OLLAMA_MODEL_IDS) return OLLAMA_MODEL_IDS[base]!;
	}
	return model.slice("ollama/".length);
}

/** Remove catalog-only routing namespaces before an OpenAI-compatible request
 * reaches its provider endpoint. Native OpenAI model ids intentionally pass
 * through because slashes can be part of a real endpoint id. The evren gateway
 * namespaces every catalog id as "evren/<model>" but exposes its models under
 * the bare id (live 2026-09-23: "evren/glm-5.3" -> 404 model_not_found with
 * suggested_models ["glm-5.3"]; bare "glm-5.3" -> 200). Experiential Labs has the
 * same shape: its catalog ids are "experiential/<model>" while the gateway serves
 * the bare id (verified live 2026-10-03 against EXPL_API_KEY). */
export function openAICompatibleWireModel(model: string): string {
	const stripped = model.startsWith("evren/") ? model.slice("evren/".length)
		: model.startsWith("experiential/") ? model.slice("experiential/".length)
		: model.startsWith("refuseless/") ? model.slice("refuseless/".length)
		: model;
	const ollamaModel = ollamaWireModel(stripped);
	return ollamaModel.startsWith("groq/")
		? ollamaModel.slice("groq/".length)
		: ollamaModel;
}
