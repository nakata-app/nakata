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
