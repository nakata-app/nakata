import { expect, test } from "bun:test";
import { resetCustomProvidersCacheForTest } from "./custom-providers.ts";
import { detectProviderType, modelCatalog } from "./model-catalog.ts";

/** Load the desktop pre-boot fallback. Computed specifier so the type checker
 *  leaves it `any` instead of resolving a .js outside tsconfig's include. */
async function desktopFallback(): Promise<string[]> {
	const url = new URL(
		"../../apps/desktop/frontend/model-catalog.js",
		import.meta.url,
	).href;
	return ((await import(url)) as { MODELS: string[] }).MODELS;
}

// The desktop app ships a static fallback copy of the model catalog
// (apps/desktop/frontend/model-catalog.js) for the pre-boot window before it
// fetches the live list from the CLI. These two MUST stay identical, or the
// desktop's offline picker drifts from what the CLI actually offers. This test
// is the lockstep guard: any add/remove/reorder in modelCatalog() that isn't
// mirrored in the desktop list fails the battery.
//
// The desktop file is plain ES-module JS outside tsconfig's include, so it is
// pulled in via a computed dynamic import() (a non-literal specifier, which the
// type checker leaves as `any` instead of trying to resolve a .js declaration).
test("desktop fallback MODELS mirrors the CLI modelCatalog() exactly", async () => {
	const prevDev = process.env.SVELKA_DEV;
	const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
	const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
	// Pin the production catalog: isolate from the operator's ~/.nakata/custom-providers.json
	// (which may mirror curated namespaces like refuseless/*) and omit SVELKA_DEV OAuth ids.
	delete process.env.SVELKA_DEV;
	process.env.NAKATA_RUNTIME_HOME = "/nonexistent-nakata-test-home";
	process.env.SVELKA_RUNTIME_HOME = "/nonexistent-nakata-test-home";
	resetCustomProvidersCacheForTest();
	try {
		expect(await desktopFallback()).toEqual(modelCatalog());
	} finally {
		if (prevDev === undefined) delete process.env.SVELKA_DEV;
		else process.env.SVELKA_DEV = prevDev;
		if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
		if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
		resetCustomProvidersCacheForTest();
	}
});

// OAuth models are subscription-backed routes we use on the dev machine only
// (claude-code/ Anthropic OAuth, gpt-5.5 / gpt-5.6-sol|terra ChatGPT OAuth).
// They must NEVER reach a customer: not in the production catalog, not in the
// desktop pre-boot fallback. The sole gate is SVELKA_DEV, so this locks it —
// a regression that lists an OAuth model for customers fails the battery.
test("OAuth (subscription) models are dev-only, never customer-facing", async () => {
	const isOauth = (m: string) => detectProviderType(m) === "oauth";
	const prevDev = process.env.SVELKA_DEV;
	try {
		// Customer build (no SVELKA_DEV): zero OAuth models, on both surfaces.
		delete process.env.SVELKA_DEV;
		expect(modelCatalog().filter(isOauth)).toEqual([]);
		expect((await desktopFallback()).filter(isOauth)).toEqual([]);

		// Dev machine (SVELKA_DEV=1) is the only surface that lists them.
		process.env.SVELKA_DEV = "1";
		expect(modelCatalog().some(isOauth)).toBe(true);
	} finally {
		if (prevDev === undefined) delete process.env.SVELKA_DEV;
		else process.env.SVELKA_DEV = prevDev;
	}
});
