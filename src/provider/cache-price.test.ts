import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTheme } from "../tui2/shared/theme.ts";
import { renderModelPicker } from "../tui2/view-panel-pickers.ts";
import { activeCacheQuote, cacheQuote } from "./cache-price.ts";
import { resetCustomProvidersCacheForTest } from "./custom-providers.ts";

const date = "2026-12-30";
const endpoint = {
	tag: "primary", status: 0, context_length: 1_000_000,
	supported_parameters: ["tools"], pricing: { input_cache_read: "0.000000003" },
};
const zero = { ...endpoint, tag: "other", pricing: { input_cache_read: "0" } };

test("cache ranking excludes unknown, offline, short and text-only endpoints", () => {
	const data = [endpoint, { ...zero, status: 1 }, { ...zero, context_length: 1000 },
		{ ...zero, supported_parameters: [] }, { ...zero, pricing: {} }];
	expect(cacheQuote(data, "primary", 1e6, date)?.minimum).toBe(0.003);
	expect(cacheQuote(data, "other", 1e6, date)).toBeUndefined();
	expect(cacheQuote([...data, zero], "primary", 1e6, date)?.minimum).toBe(0);
	expect(activeCacheQuote({ tag: "other", read: null, minimum: 0, date }, { order: ["other"] })).toBeUndefined();
});

test("picker marks the lowest primary, keeps provider search and drops stale stars", () => {
	const home = mkdtempSync(join(tmpdir(), "picker-cache-"));
	const old = process.env.NAKATA_RUNTIME_HOME;
	try {
		process.env.NAKATA_RUNTIME_HOME = home;
		const id = "fixture/vendor/model";
		const render = (primary: string, tag: string) => {
			writeFileSync(join(home, "custom-providers.json"), JSON.stringify({ providers: {
				fixture: { baseUrl: "https://openrouter.ai/api/v1", models: ["vendor/model"],
					modelProviders: { "vendor/model": { order: [primary], only: [primary] } },
					cacheQuotes: { "vendor/model": cacheQuote([endpoint, zero], tag, 1e6, date) } },
			} }));
			resetCustomProvidersCacheForTest();
			return Bun.stripANSI(renderModelPicker({ models: [id], current: id,
				query: primary, selected: 0 }, 90, getTheme(undefined), 35).join("\n"));
		};
		expect(render("other", "other")).toContain("★ fixture/vendor/model");
		expect(render("other", "other")).toContain("cache read $0/M");
		expect(render("primary", "primary")).not.toContain("★");
		expect(render("primary", "other")).not.toContain("cache read");
	} finally {
		if (old === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = old;
		resetCustomProvidersCacheForTest();
		rmSync(home, { recursive: true, force: true });
	}
});
