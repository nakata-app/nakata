import { expect, test } from "bun:test";
import * as catalog from "./model-catalog.ts";
import * as factory from "./index.ts";

test("provider facade preserves the canonical catalog exports", () => {
 const names = ["canonicalModelId", "cheapestModelForProvider", "detectProviderType", "mergeModelCatalog", "modelCatalog", "modelCatalogDisplayName", "providerDisplayLabel"] as const;
 for (const name of names) expect(factory[name]).toBe(catalog[name]);
});

// MiniMax retired M2/M2.5/M2.7 on the Anthropic-compatible endpoint: live probe
// on 2026-10-31 returned 404 not_found_error ("is no longer available") for all
// of them while /v1/models still listed them. Offering them in the picker meant
// the user could only fail after selecting. M3 / M3.1-Flash resolve the model
// (they stop at 402 insufficient balance, which is account state, not absence).
test("minimax catalog offers only ids the endpoint still serves", () => {
 const minimax = catalog.catalogForType("minimax");
 expect(minimax).toContain("MiniMax-M3");
 expect(minimax).toContain("MiniMax-M3.1-Flash");
 for (const retired of ["MiniMax-M2", "MiniMax-M2.5", "MiniMax-M2.7", "MiniMax-M2.7-highspeed"]) {
  expect(minimax).not.toContain(retired);
 }
 // The default the provider falls back to must itself be served, or every
 // user without an explicit --model starts on a guaranteed 404.
 expect(catalog.cheapestModelForProvider("minimax")).toBe("MiniMax-M3.1-Flash");
});

test("catalog preserves curated routes and does not merge untrusted discovery", () => {
 const models = catalog.modelCatalog();
 expect(models.length).toBeGreaterThan(20);
 expect(catalog.mergeModelCatalog(["untrusted/new-model"])).toEqual(models);
 expect(catalog.detectProviderType("ollama/glm-5.2")).toBe("ollama");
 expect(catalog.detectProviderType("glm-5.2")).toBe("glm");
 expect(catalog.canonicalModelId("nvidia/nemotron-3.5-lightning")).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
 expect(catalog.canonicalModelId("ollama/nemotron-3.5-lightning")).toBe("ollama/nemotron-3.5-lightning");
 // retired deepseek-v4-flash migrates to v4.1-flash
 expect(catalog.canonicalModelId("deepseek-v4-flash")).toBe("deepseek-v4.1-flash");
 // exact-match only: the vision-exp sibling is NOT a legacy checkpoint, must pass through
 expect(catalog.canonicalModelId("deepseek-v4-flash-vision-exp")).toBe("deepseek-v4-flash-vision-exp");
});

// 2026-12-21 frontier releases verified live against OpenRouter /models on
// 2026-12-22. They must be curated (picker-visible) and route to openrouter,
// while OpenAI/Anthropic non-native-key additions stay out of the native
// provider catalogs so they never hit a missing native key.
test("2026-12-21 frontier slugs are curated and routed via openrouter", () => {
 const models = catalog.modelCatalog();
 const frontier = [
  "openai/gpt-6.2-cyber",
  "anthropic/claude-opus-5.6",
  "anthropic/claude-sonnet-5.6",
  "subquadratic/subq-savant-1.5",
  "prime-intellect/intellect-4",
  "prime-intellect/intellect-4:free",
  "google/gemini-helium",
  "~google/gemini-helium-latest",
 ];
 for (const slug of frontier) {
  expect(models).toContain(slug);
  expect(catalog.catalogForType("openrouter")).toContain(slug);
  expect(catalog.detectProviderType(slug)).toBe("openrouter");
 }
 expect(catalog.catalogForType("openai")).not.toContain("openai/gpt-6.2-cyber");
 expect(catalog.catalogForType("anthropic")).not.toContain("anthropic/claude-opus-5.6");
 expect(catalog.catalogForType("anthropic")).not.toContain("anthropic/claude-sonnet-5.6");
 // The 402 fallback still picks the first curated :free route (nvidia), not a later one.
 expect(catalog.freeOpenRouterModel()).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
});

// 2026-12-26: the open-source source tree had no Refuseless provider, so every
// abliterated/uncensored model disappeared from the picker. All ids live under
// the "refuseless/" namespace (bare glm-/deepseek-/kimi- ids would mis-route)
// and resolve through REFUSELESS_API_KEY / REFUSELESS_BASE_URL.
test("refuseless abliterated models are curated and route via their namespace", () => {
 const models = catalog.modelCatalog();
 const ids = [
  "refuseless/glm-5.3-abliterated",
  "refuseless/glm-5.3-flash-abliterated",
  "refuseless/glm-5.4-abliterated",
  "refuseless/deepseek-v4.1-flash-abliterated",
  "refuseless/deepseek-v4.1-flash-abliterated-fast",
  "refuseless/kimi-k3.1-pro-abliterated",
  "refuseless/qwen4-35b-abliterated",
  "refuseless/nano-qwen4-unc",
  "refuseless/nano-qwen4-abl",
  "refuseless/nano-glm-abl",
  "refuseless/nano-ds-abl",
  "refuseless/nano-kimi-abl",
  "refuseless/abliterated-model",
  "refuseless/abliterated-model-large",
  "refuseless/abliterated-model-large-v2",
  "refuseless/abliterated-model-large-flash",
  "refuseless/abliterated-model-large-flash-v2",
 ];
 for (const id of ids) {
  expect(models).toContain(id);
  expect(catalog.catalogForType("refuseless")).toContain(id);
  expect(catalog.detectProviderType(id)).toBe("refuseless");
  expect(catalog.namesProviderNamespace(id)).toBe(true);
 }
 expect(catalog.providerDisplayLabel("refuseless")).toBe("Refuseless");
 // Native ids keep their own providers: the namespace must not leak.
 expect(catalog.detectProviderType("glm-5.3")).toBe("glm");
 expect(catalog.detectProviderType("kimi-k3")).toBe("moonshot");
 // Isolate from the operator's ~/.nakata/custom-providers.json, which may also
 // declare a "refuseless" entry (local gateway override); the curated provider
 // itself must route without it.
 const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
 const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
 process.env.NAKATA_RUNTIME_HOME = "/nonexistent-nakata-test-home";
 process.env.SVELKA_RUNTIME_HOME = "/nonexistent-nakata-test-home";
 try {
  const cfg = factory.resolveProviderConfig("refuseless/glm-5.3-abliterated", { explicit: true });
  expect(cfg.type).toBe("refuseless");
  expect(cfg.model).toBe("refuseless/glm-5.3-abliterated");
 } finally {
  if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
  else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
  if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
  else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
 }
 expect(factory.PRIMARY_KEY_ENV.refuseless).toBe("REFUSELESS_API_KEY");
});

test("detectProviderType preserves exact precedence and case-insensitivity with Set lookup", () => {
 expect(catalog.detectProviderType("GROK-4.7")).toBe("xai");
 expect(catalog.detectProviderType("grok-4.5")).toBe("xai");
 expect(catalog.detectProviderType("nvidia/nemotron-3-ultra-550b-a55b:free")).toBe("openrouter");
 expect(catalog.detectProviderType("NVIDIA/NEMOTRON-3.5-LIGHTNING-30B-A3B")).toBe("nvidia");
 expect(catalog.detectProviderType("Z-AI/GLM-5.2")).toBe("nvidia");
 expect(catalog.detectProviderType("DEEPSEEK-AI/DEEPSEEK-V4-PRO")).toBe("nvidia");
 expect(catalog.detectProviderType("OLLAMA/KIMI-K3")).toBe("ollama");
 expect(catalog.detectProviderType("totally-unknown-model-xyz")).toBe("custom");
});
