import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import {
	readWebFetchCache,
	resolveWebFetchMaxChars,
	truncateAndCacheWebContent,
	webFetchCacheKey,
	webFetchTool,
	writeWebFetchCache,
} from "./web-fetch.ts";

describe("web-fetch truncate-and-store (15K cap + disk cache)", () => {
	const savedEnv = new Map<string, string | undefined>();
	let tempHome = "";

	beforeEach(() => {
		for (const key of ["NAKATA_STATE_HOME", "SVELKA_RUNTIME_HOME", "NAKATA_WEBFETCH_MAX_CHARS", "SVELKA_WEBFETCH_MAX_CHARS", "NAKATA_NO_WEB_CACHE"]) {
			savedEnv.set(key, process.env[key]);
		}
		tempHome = mkdtempSync(join(tmpdir(), "nakata-webfetch-test-"));
		process.env.NAKATA_STATE_HOME = tempHome;
		delete process.env.NAKATA_WEBFETCH_MAX_CHARS;
		delete process.env.SVELKA_WEBFETCH_MAX_CHARS;
		delete process.env.NAKATA_NO_WEB_CACHE;
	});

	afterEach(() => {
		for (const [key, val] of savedEnv.entries()) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
		savedEnv.clear();
		if (tempHome) rmSync(tempHome, { recursive: true, force: true });
	});

	test("defaults to 15,000 chars and honors NAKATA_WEBFETCH_MAX_CHARS override", () => {
		expect(resolveWebFetchMaxChars({})).toBe(15_000);
		expect(resolveWebFetchMaxChars({ NAKATA_WEBFETCH_MAX_CHARS: "24000" })).toBe(24_000);
		expect(resolveWebFetchMaxChars({ SVELKA_WEBFETCH_MAX_CHARS: "8000" })).toBe(8_000);
	});

	test("returns short content verbatim without writing to disk cache", () => {
		const text = "Short article body.\nSecond line.";
		const out = truncateAndCacheWebContent(text, "https://example.com/short", 15_000);
		expect(out).toBe(text);
	});

	test("truncates >15K content to 75% head + 25% tail and caches full text on disk for Read", () => {
		const lines = Array.from({ length: 1_000 }, (_, i) => `Line ${i + 1}: ${"alpha beta gamma delta ".repeat(2)}`);
		const fullText = lines.join("\n");
		expect(fullText.length).toBeGreaterThan(40_000);

		const out = truncateAndCacheWebContent(fullText, "https://docs.example.com/deep-dive", 15_000);
		expect(out.length).toBeLessThan(16_000);
		expect(out).toContain("Line 1: alpha beta gamma delta");
		expect(out).toContain("Line 1000: alpha beta gamma delta");
		expect(out).toContain("chars omitted out of");
		expect(out).toContain("use Read with offset=");

		const match = out.match(/Full text saved to ([^\s(]+)/);
		expect(match).not.toBeNull();
		const savedPath = match![1]!;
		expect(existsSync(savedPath)).toBe(true);
		expect(readFileSync(savedPath, "utf8")).toBe(fullText);
	});

	test("webFetchCacheKey is case-insensitive on URL and trims whitespace", () => {
		const k1 = webFetchCacheKey("https://EXAMPLE.COM/Docs  ", "  summarize ");
		const k2 = webFetchCacheKey("https://example.com/Docs", "summarize");
		expect(k1).toBe(k2);
	});

	test("writeWebFetchCache and readWebFetchCache round-trip", () => {
		const key = "testkey123";
		const data = { content: "Sample fetched markdown body" };
		writeWebFetchCache(key, data);
		const cached = readWebFetchCache(key);
		expect(cached).toEqual(data);
	});

	test("writeWebFetchCache ignores error results", () => {
		const key = "errkey123";
		writeWebFetchCache(key, { content: "Error 500", isError: true });
		expect(readWebFetchCache(key)).toBeNull();
	});

	test("readWebFetchCache rejects expired entries (>30 min)", () => {
		const key = "expiredkey";
		const cacheFile = join(nakataStateHome(), "cache", "web", `fetch-${key}.json`);
		writeWebFetchCache(key, { content: "Valid once" });
		expect(readWebFetchCache(key)).not.toBeNull();

		// Manually backdate the entry
		const expiredTs = Date.now() - 35 * 60 * 1000;
		writeFileSync(cacheFile, JSON.stringify({ ts: expiredTs, data: { content: "Valid once" } }), "utf8");
		expect(readWebFetchCache(key)).toBeNull();
	});

	test("executeWebFetch returns cached result directly on second call", async () => {
		const url = "https://cached-example.org/page";
		const key = webFetchCacheKey(url);
		writeWebFetchCache(key, { content: "Instant cached content without network" });

		const res = await webFetchTool.execute({ url }, { cwd: "/tmp", env: {}, readFileState: new Map() });
		expect(res.content).toBe("Instant cached content without network");
	});
});
