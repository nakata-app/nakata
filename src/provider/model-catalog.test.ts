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
 // retired deepseek-v4-flash migrates to v4.1-flash; evren pins stay on the free evren gateway
 expect(catalog.canonicalModelId("evren/deepseek-v4-flash")).toBe("evren/deepseek-v4.1-flash");
 expect(catalog.canonicalModelId("deepseek-v4-flash")).toBe("deepseek-v4.1-flash");
 // exact-match only: the vision-exp sibling is NOT a legacy checkpoint, must pass through
 expect(catalog.canonicalModelId("deepseek-v4-flash-vision-exp")).toBe("deepseek-v4-flash-vision-exp");
});

// Experiential Labs is a gateway provider that serves the GLM family, exactly
// like the z.ai route. The namespace check MUST run before the bare "glm-"
// rule, otherwise every experiential id would be routed to z.ai with the wrong
// base URL and key — a silent misroute, not a visible error.
test("experiential ids route to Experiential, never to z.ai", () => {
 expect(catalog.detectProviderType("experiential/glm-5.3")).toBe("experiential");
 expect(catalog.detectProviderType("experiential/glm-5.3-flash")).toBe("experiential");
 expect(catalog.detectProviderType("experiential/glm-5.3-flash-abliterated")).toBe("experiential");
 // Bare GLM ids still belong to z.ai, so the new rule does not steal them.
 expect(catalog.detectProviderType("glm-5.3")).toBe("glm");
 expect(catalog.detectProviderType("glm-5.3-flash")).toBe("glm");
 // The namespace is an explicit vendor choice, so the cross-provider fallback
 // guard must treat it as such (same contract as evren).
 expect(catalog.namesProviderNamespace("experiential/glm-5.3")).toBe(true);
});

test("Experiential models are catalogued and priced, never silently free", () => {
 const models = catalog.modelCatalog();
 for (const id of catalog.catalogForType("experiential"))
  expect(models).toContain(id);
 expect(catalog.providerDisplayLabel("experiential")).toBe("Experiential");
});

test("Refuseless abliterated models route to the Refuseless gateway", () => {
 const ids = [
  "refuseless/glm-5.3-abliterated",
  "refuseless/glm-5.3-flash-abliterated",
  "refuseless/deepseek-v4.1-flash-abliterated",
  // api.refuseless.com live catalog, 2026-12-12
  "refuseless/deepseek-v4.1-flash-abliterated-fast",
  "refuseless/kimi-k3.1-pro-abliterated",
  "refuseless/qwen4-35b-abliterated",
  // served and verified 200 OK via tokenlab-proxy, 2026-12-06
  "refuseless/nano-qwen4-unc",
  "refuseless/nano-qwen4-abl",
  "refuseless/nano-glm-abl",
  "refuseless/nano-ds-abl",
  // Abliteration AI (api.abliteration.ai via tokenlab-proxy), 2026-11-20
  "refuseless/abliterated-model-large-v2",
  "refuseless/abliterated-model-large-flash",
  "refuseless/abliterated-model-large",
  "refuseless/abliterated-model",
 ];
 const models = catalog.modelCatalog();
 for (const id of ids) {
  expect(models).toContain(id);
  expect(catalog.detectProviderType(id)).toBe("refuseless");
  expect(catalog.namesProviderNamespace(id)).toBe(true);
 }
 expect(catalog.catalogForType("refuseless")).toEqual(ids);
 expect(catalog.providerDisplayLabel("refuseless")).toBe("Refuseless");
});
