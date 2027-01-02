import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import {
	htmlToText,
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

function referenceHtmlToText(html: string): string {
	let s = html
		.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
		.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
		.replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, "")
		.replace(/<head[^>]*>[\s\S]*?<\/head>/gi, "")
		.replace(/<!--[\s\S]*?-->/g, "");
	s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => {
		const n = Number.parseInt(lvl, 10);
		return `\n\n${"#".repeat(n)} ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`;
	});
	s = s.replace(
		/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
		(_, href, text) => {
			const t = text.replace(/<[^>]+>/g, " ").trim();
			return t ? `[${t}](${href})` : href;
		},
	);
	s = s.replace(
		/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi,
		(_, _t, inner) => `**${inner.replace(/<[^>]+>/g, " ").trim()}**`,
	);
	s = s.replace(
		/<li[^>]*>([\s\S]*?)<\/li>/gi,
		(_, inner) => `\n- ${inner.replace(/<[^>]+>/g, " ").trim()}`,
	);
	s = s
		.replace(/<\/(p|div|section|article|tr|h[1-6]|ul|ol|table)>/gi, "\n\n")
		.replace(/<br\s*\/?>/gi, "\n");
	s = s
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#0*39;|&apos;/g, "'")
		.replace(/&mdash;/g, "\u2014")
		.replace(/&ndash;/g, "\u2013")
		.replace(/&hellip;/g, "…")
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h) =>
			String.fromCodePoint(Number.parseInt(h, 16)),
		)
		.replace(/&#(\d+);/g, (_, d) =>
			String.fromCodePoint(Number.parseInt(d, 10)),
		);
	return s
		.replace(/<[^>]+>/g, " ")
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

describe("htmlToText parity and adversarial O(N^2) guard", () => {
	test("matches reference byte-for-byte across normal, mixed-case, Turkish İ, non-BMP, and fuzzed HTML", () => {
		const samples = [
			"<html><head><title>T</title><STYLE>.x{}</STYLE></head><body><H1>İSTANBUL 🚀</H1><p>Merhaba <A href='https://ex.com'>İstanbul</A> <STRONG>kalın</STRONG> <B>bold</B></p><ul><LI>bir</li><LI>iki</LI></ul><!-- yorum --><script>bad()</script><NOSCRIPT>ns</NOSCRIPT></body></html>",
			"İİİ<b>kalın</b>İİİ<a href='u'>🚀𐍈</a>İİİ",
			"<!-- unclosed comment <b>unclosed bold <script>unclosed script",
			"<b>closed</b>" + "<b>unclosed".repeat(20),
			"<H6>six</H6><h1 class='a'>one</h1><h6>mismatch</H5><b>nested <strong>inner</strong></b>",
		];
		let seed = 1337;
		const rand = () => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 0x100000000;
		};
		const tokens = [
			"<b>", "</b>", "<B>", "</B>", "<strong>", "</strong>",
			"<a href='x'>", "</a>", "</A>", "<h1>", "</h1>", "</H1>",
			"<li>", "</li>", "<script>", "</script>", "</SCRIPT>",
			"<style>", "</style>", "<!--", "-->", "<p>", "</p>", "<br/>",
			"İ", "ı", "🚀", "text ", "\n", "&amp;",
		];
		for (let i = 0; i < 60; i++) {
			let s = "";
			const len = 10 + Math.floor(rand() * 50);
			for (let j = 0; j < len; j++) {
				s += tokens[Math.floor(rand() * tokens.length)];
			}
			samples.push(s);
		}
		for (const sample of samples) {
			expect(htmlToText(sample)).toBe(referenceHtmlToText(sample));
		}
	});

	test("handles 10k unclosed <b> and 112KB unclosed HTML in linear time (<50ms)", () => {
		const unclosed10k = "<b>".repeat(10_000) + "tail";
		const unclosed112k = ("<script>var x=1;" + "<div><b><strong><li><a href='x'>".repeat(50)).repeat(50);
		const t0 = performance.now();
		expect(htmlToText(unclosed10k)).toBe("tail");
		expect(htmlToText(unclosed112k)).toBe("var x=1; ".repeat(50).trim());
		expect(performance.now() - t0).toBeLessThan(50);
	});
});
