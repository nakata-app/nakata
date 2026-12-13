import { describe, expect, test } from "bun:test";
import {
	sessionMemoryCacheFile,
	canUseSessionMemoryCache,
	shouldRefreshSessionMemory,
	shouldUseLegacySessionMemoryCache,
} from "./memory-refresh.ts";

describe("project-scoped startup memory", () => {
	test("isolates projects and profile namespaces in the cache filename", () => {
		expect(sessionMemoryCacheFile("/project/a", "sessions")).not.toBe(sessionMemoryCacheFile("/project/b", "sessions"));
		expect(sessionMemoryCacheFile("/project/a", "sessions")).not.toBe(sessionMemoryCacheFile("/project/a", "other"));
		expect(sessionMemoryCacheFile("/project/a/", "sessions")).toBe(sessionMemoryCacheFile("/project/a", "sessions"));
	});
	test("does not inject expired, missing, or future-dated caches", () => {
		const now = 1_800_000_000_000;
		expect(canUseSessionMemoryCache(now - 60_000, now)).toBe(true);
		for (const stamp of [null, now - 86_400_001, now + 1, NaN]) {
			expect(canUseSessionMemoryCache(stamp, now)).toBe(false);
			expect(shouldRefreshSessionMemory(stamp, now)).toBe(true);
		}
	});
});

describe("session memory cache refresh", () => {
	test("skips the heavyweight refresh while the cache is fresh", () => {
		const now = Date.parse("2026-07-29T16:30:00Z");
		expect(shouldRefreshSessionMemory(now - 60_000, now)).toBe(false);
	});

	test("refreshes when the cache is stale or missing", () => {
		const now = Date.parse("2026-07-29T16:30:00Z");
		expect(
			shouldRefreshSessionMemory(now - 24 * 60 * 60 * 1000 - 1, now),
		).toBe(true);
		expect(shouldRefreshSessionMemory(null, now)).toBe(true);
	});
});


describe("legacy session memory cache", () => {
	test("does not launch fallback retrieval when native memory is explicitly disabled", () => {
		expect(shouldUseLegacySessionMemoryCache(false, undefined, false)).toBe(false);
	});
	test("is used only when per-turn Mnemonics is not configured", () => {
		expect(shouldUseLegacySessionMemoryCache(false, undefined)).toBe(true);
		expect(shouldUseLegacySessionMemoryCache(false, "")).toBe(true);
		expect(shouldUseLegacySessionMemoryCache(false, "   ")).toBe(true);
		expect(
			shouldUseLegacySessionMemoryCache(
				false,
				"http://127.0.0.1:7810",
			),
		).toBe(false);
	});

	test("is disabled in lean mode regardless of daemon URL", () => {
		expect(shouldUseLegacySessionMemoryCache(true, undefined)).toBe(false);
		expect(
			shouldUseLegacySessionMemoryCache(
				true,
				"http://127.0.0.1:7810",
			),
		).toBe(false);
	});
});
