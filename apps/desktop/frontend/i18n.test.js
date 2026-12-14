import { afterEach, expect, test } from "bun:test";
import { resolveLanguage, setLanguage, t } from "./i18n.js";
import { readFileSync } from "node:fs";

afterEach(() => setLanguage("en"));

test("system language picks Turkish only for a Turkish OS", () => {
	expect(resolveLanguage("system", "tr-TR")).toBe("tr");
	expect(resolveLanguage("system", "en-GB")).toBe("en");
	expect(resolveLanguage("system", "de-DE")).toBe("en");
	expect(resolveLanguage("en", "tr-TR")).toBe("en");
	expect(resolveLanguage("tr", "en-US")).toBe("tr");
});

test("t translates, fills placeholders, and falls back to English", () => {
	expect(t("Try again")).toBe("Try again");
	setLanguage("tr");
	expect(t("Try again")).toBe("Tekrar dene");
	expect(t("Retry with {model}", { model: "gpt-5.5" })).toBe("gpt-5.5 ile tekrar dene");
	expect(t("Some string nobody translated")).toBe("Some string nobody translated");
});

test("every data-i18n string in index.html has a Turkish translation", () => {
	setLanguage("tr");
	const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
	const decode = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&ldquo;/g, "“").replace(/&rdquo;/g, "”").replace(/&quot;/g, '"');
	const missing = [];
	let seen = 0;
	for (const m of html.matchAll(/<(\w+)[^>]*\sdata-i18n(?:\s|>)[^>]*>([^<]*)</g)) {
		const text = decode(m[2]).replace(/\s+/g, " ").trim();
		seen++;
		if (text && t(text) === text) missing.push(text);
	}
	for (const m of html.matchAll(/data-i18n-attrs="([^"]+)"/g)) {
		const tag = html.slice(html.lastIndexOf("<", m.index), html.indexOf(">", m.index));
		for (const attr of m[1].split(/\s+/)) {
			const v = tag.match(new RegExp(`${attr}="([^"]*)"`));
			if (v && t(decode(v[1])) === decode(v[1])) missing.push(`${attr}: ${v[1]}`);
		}
	}
	expect(seen).toBeGreaterThan(60);
	expect(missing).toEqual([]);
});

test("run steps read naturally in Turkish and unchanged in English", async () => {
	const { stepSentence, liveHeadline } = await import("./tool-feed.js");
	const ran = { name: "Bash", input: { command: "ls -la" }, status: "completed", result: "x" };
	expect(stepSentence(ran)).toBe("Ran ls -la");
	setLanguage("tr");
	expect(stepSentence(ran)).toBe("Çalıştırdı: ls -la");
	expect(stepSentence({ name: "Bash", input: { command: "ls /x" }, status: "completed", isError: true, result: "Exit code 1\nno" })).toBe("Başarısız (çıkış 1): ls /x");
	expect(liveHeadline({ name: "WebSearch", input: { query: "hava" }, status: "running" })).toBe("Web'de arıyor: hava…");
	expect(liveHeadline(null)).toBe("Düşünüyor…");
});
