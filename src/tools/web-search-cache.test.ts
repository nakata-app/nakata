import { describe, expect, test } from "bun:test";
import {
	readSearchCache,
	searchCacheKey,
	writeSearchCache,
	webSearchTool,
} from "./web-search.ts";
import type { ToolContext } from "./types.ts";

describe("WebSearch disk caching", () => {
	test("searchCacheKey is case-insensitive and trims whitespace", () => {
		const k1 = searchCacheKey("ddg", "Bun Test Runner", 10);
		const k2 = searchCacheKey("ddg", "  bun test runner  ", 10);
		const k3 = searchCacheKey("brave", "bun test runner", 10);
		expect(k1).toBe(k2);
		expect(k1).not.toBe(k3);
	});

	test("writeSearchCache and readSearchCache round-trip", () => {
		const key = "test_search_key_" + Date.now();
		const data = { content: "1. Bun docs\nhttps://bun.sh", isError: false };

		writeSearchCache(key, data);
		const cached = readSearchCache(key);
		expect(cached).not.toBeNull();
		expect(cached!.content).toBe(data.content);
		expect(cached!.isError).toBe(false);
	});

	test("writeSearchCache ignores error results", () => {
		const key = "test_err_key_" + Date.now();
		const data = { content: "Rate limited", isError: true };

		writeSearchCache(key, data);
		const cached = readSearchCache(key);
		expect(cached).toBeNull();
	});

	test("executeWebSearch returns cached result directly on second call", async () => {
		const query = "test-cached-query-" + Date.now();
		const fakeResult = { content: "Search results for \"" + query + "\":\n\n1. Example\n   https://example.com", isError: false };
		const key = searchCacheKey("ddg", query, 10);

		// Seed cache
		writeSearchCache(key, fakeResult);

		const ctx: ToolContext = {
			cwd: "/tmp",
			env: { SVELKA_SEARCH_PROVIDER: "ddg" },
			readFileState: new Map(),
		};

		const res = await webSearchTool.execute({ query }, ctx);
		expect(res.content).toBe(fakeResult.content);
		expect(res.isError).toBeFalsy();
	});
});
