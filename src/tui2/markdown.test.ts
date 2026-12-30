// E2E tests for src/tui2/markdown.ts: block-level markdown -> ANSI string[]
// renderer. Verifies parity with TUI1's parsing logic (fences, headings,
// lists, blockquotes, HR, GFM tables, inline code/bold/italic/links,
// strikethrough, autolinks, streaming safety, cache, visible width).

import { describe, expect, test } from "bun:test";
import {
	ansiVisibleWidth,
	inlineMarkdown,
	renderMarkdown,
	renderStreamedMarkdown,
	shouldRenderAsMarkdown,
	stableStreamingMarkdown,
	streamCacheStats,
} from "./markdown.ts";
import { getTheme } from "./shared/theme.ts";

const theme = getTheme("graphite");

/** Strip all ANSI escape codes from a string (for content assertions). */
function stripAnsi(s: string): string {
	// Drop SGR colour codes and OSC 8 hyperlink wrappers; hyperlink emission
	// depends on the host terminal, so assertions must not see them.
	return s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");
}

describe("inlineMarkdown", () => {
	test("bold renders with heading color + bold SGR", () => {
		const out = inlineMarkdown("**bold**", theme);
		expect(out).toContain("\x1b[1m");
		expect(stripAnsi(out)).toBe("bold");
	});
	test("italic renders with italic SGR", () => {
		const out = inlineMarkdown("*ital*", theme);
		expect(out).toContain("\x1b[3m");
		expect(stripAnsi(out)).toBe("ital");
	});
	test("inline code renders with inlineCode color", () => {
		const out = inlineMarkdown("`code`", theme);
		expect(stripAnsi(out)).toBe("code");
		expect(out).not.toBe("code");
	});
	test("link renders label in link color and keeps url dim", () => {
		// OSC 8 emission depends on the host terminal; force it so this test
		// does not flip with the environment the suite happens to run in.
		const old = process.env.FORCE_HYPERLINK;
		try {
			process.env.FORCE_HYPERLINK = "1";
			const out = inlineMarkdown("[label](https://x.com)", theme);
			expect(stripAnsi(out)).toBe("label (https://x.com)");
			expect(out).toContain("\x1b]8;;https://x.com\x1b\\");
		} finally {
			if (old !== undefined) process.env.FORCE_HYPERLINK = old;
			else delete process.env.FORCE_HYPERLINK;
		}
	});
	test("strikethrough renders with strike SGR", () => {
		const out = inlineMarkdown("~~struck~~", theme);
		expect(out).toContain("\x1b[9m");
		expect(stripAnsi(out)).toBe("struck");
	});
	test("bare URL renders in link color, trailing punctuation stays plain", () => {
		const out = inlineMarkdown("see https://x.com.", theme);
		expect(stripAnsi(out)).toBe("see https://x.com.");
	});
	test("autolink <url> strips angle brackets", () => {
		const out = inlineMarkdown("<https://y.com>", theme);
		expect(stripAnsi(out)).toBe("https://y.com");
	});
	test("code-wrapped URL still becomes a link", () => {
		const out = inlineMarkdown("`https://z.com`", theme);
		expect(stripAnsi(out)).toBe("https://z.com");
	});
	test("plain text passes through untouched (no ANSI)", () => {
		const out = inlineMarkdown("hello world", theme);
		expect(out).toBe("hello world");
	});
});

describe("stableStreamingMarkdown", () => {
	test("unmatched ** on the streaming tail is stripped", () => {
		const out = stableStreamingMarkdown("done **bold");
		expect(out).toBe("done bold");
	});
	test("matched ** stays intact", () => {
		const out = stableStreamingMarkdown("done **bold** now");
		expect(out).toBe("done **bold** now");
	});
	test("open fence (odd count) returns text unchanged", () => {
		const out = stableStreamingMarkdown("```js\nconst x = 1;");
		expect(out).toBe("```js\nconst x = 1;");
	});
	test("unmatched backtick on the tail is stripped", () => {
		const out = stableStreamingMarkdown("text `code");
		expect(out).toBe("text code");
	});
	test("earlier lines are not touched even if trailing line is unmatched", () => {
		const out = stableStreamingMarkdown("**bold**\n**unmatched");
		expect(out).toBe("**bold**\nunmatched");
	});
});

describe("shouldRenderAsMarkdown", () => {
	test("fenced code block (2 fences) -> true", () => {
		expect(shouldRenderAsMarkdown("```js\nconst x\n```")).toBe(true);
	});
	test("single fence (streaming) -> false", () => {
		expect(shouldRenderAsMarkdown("```js\nconst x")).toBe(false);
	});
	test("pipe table with separator -> true", () => {
		expect(shouldRenderAsMarkdown("a | b\n--- | ---")).toBe(true);
	});
	test("plain prose -> false", () => {
		expect(shouldRenderAsMarkdown("just a paragraph")).toBe(false);
	});
	test("empty -> false", () => {
		expect(shouldRenderAsMarkdown("")).toBe(false);
	});
});

describe("renderMarkdown", () => {
	test("fenced code block shows fence markers + highlighted body (upstream)", () => {
		const rows = renderMarkdown("```js\nconst x = 1;\n```", theme);
		expect(rows.length).toBe(3);
		expect(stripAnsi(rows[0]!)).toBe("```js");
		expect(stripAnsi(rows[1]!)).toBe("  const x = 1;");
		expect(stripAnsi(rows[2]!)).toBe("```");
	});
	test("heading renders bold", () => {
		const rows = renderMarkdown("# Title", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("Title");
		expect(rows[0]).toContain("\x1b[1m");
	});
	test("no-space heading hides the hash (no stray #)", () => {
		const rows = renderMarkdown("##Başlık", theme);
		expect(stripAnsi(rows[0]!)).toBe("Başlık");
		expect(rows[0]).not.toContain("#");
		expect(rows[0]).toContain("\x1b[1m");
	});
	test("hash-only line stays literal text (not a heading)", () => {
		const rows = renderMarkdown("##", theme);
		expect(stripAnsi(rows[0]!)).toBe("##");
	});
	test("bullet list renders with marker", () => {
		const rows = renderMarkdown("- one\n- two", theme);
		expect(rows.length).toBe(2);
		expect(stripAnsi(rows[0]!)).toBe("- one");
		expect(stripAnsi(rows[1]!)).toBe("- two");
	});
	test("numbered list renders with number", () => {
		const rows = renderMarkdown("1. first\n2. second", theme);
		expect(rows.length).toBe(2);
		expect(stripAnsi(rows[0]!)).toBe("1. first");
		expect(stripAnsi(rows[1]!)).toBe("2. second");
	});
	test("blockquote renders with bar prefix", () => {
		const rows = renderMarkdown("> quoted text", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("│ quoted text");
	});
	test("horizontal rule renders as 40 dashes", () => {
		const rows = renderMarkdown("---", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("─".repeat(40));
	});
	test("prose renders inline markdown", () => {
		const rows = renderMarkdown("this is **bold** text", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("this is bold text");
	});
	test("blank line between prose blocks inserts spacer", () => {
		const rows = renderMarkdown("para one\n\npara two", theme);
		expect(rows.length).toBe(3);
		expect(stripAnsi(rows[0]!)).toBe("para one");
		expect(rows[1]).toBe(" ");
		expect(stripAnsi(rows[2]!)).toBe("para two");
	});
	test("consecutive list items stay tight (no spacer)", () => {
		const rows = renderMarkdown("- a\n- b\n- c", theme);
		expect(rows.length).toBe(3);
		expect(rows[0]).not.toBe(" ");
		expect(rows[1]).not.toBe(" ");
	});
	test("GFM table renders as boxed table with aligned columns", () => {
		const md = "| name | age |\n| --- | --- |\n| Alice | 30 |\n| Bob | 25 |";
		const rows = renderMarkdown(md, theme);
		expect(rows.length).toBe(6);
		expect(stripAnsi(rows[0]!)).toBe("+-------+-----+");
		expect(stripAnsi(rows[1]!)).toBe("| name  | age |");
		expect(stripAnsi(rows[2]!)).toBe("+-------+-----+");
		expect(stripAnsi(rows[3]!)).toBe("| Alice | 30  |");
		expect(stripAnsi(rows[4]!)).toBe("| Bob   | 25  |");
		expect(stripAnsi(rows[5]!)).toBe("+-------+-----+");
	});
	test("table column width accounts for inline markup (stripped)", () => {
		const md = "| col | v |\n| --- | --- |\n| **bold** | 1 |";
		const rows = renderMarkdown(md, theme);
		expect(stripAnsi(rows[3]!)).toBe("| bold | 1 |");
	});
	test("leading/trailing blank lines are trimmed", () => {
		const rows = renderMarkdown("\n\n\nhello\n\n\n", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("hello");
	});
	test("fence body preserves empty lines as spaces", () => {
		const rows = renderMarkdown("```\n\n\n```", theme);
		expect(rows.length).toBe(4);
		expect(stripAnsi(rows[0]!)).toBe("```");
		expect(stripAnsi(rows[1]!).trim()).toBe("");
	});
});

describe("renderStreamedMarkdown", () => {
	test("plain text uses fast path (no box borders)", () => {
		const rows = renderStreamedMarkdown("just prose", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("just prose");
	});
	test("markdown table uses block parser", () => {
		const rows = renderStreamedMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |", theme);
		expect(rows.length).toBe(5);
		expect(stripAnsi(rows[0]!)).toBe("+---+---+");
	});
	test("narrow width: table fits terminal, every row same width", () => {
		const md = "| cmd | desc | ex |\n| --- | --- | --- |\n| /goal | hedef odakli icra | /goal x |\n| /video-transcript | video url transkripte cevirir | /vt https://example.com/path |";
		const rows = renderMarkdown(md, theme, 60);
		const widths = rows.map((r) => ansiVisibleWidth(r));
		for (const w of widths) expect(w).toBe(widths[0]);
		expect(widths[0]!).toBeLessThanOrEqual(60);
		// Border top/bottom intact.
		expect(stripAnsi(rows[0]!).startsWith("+")).toBe(true);
		expect(stripAnsi(rows.at(-1)!).startsWith("+")).toBe(true);
	});
	test("narrow width: long cell content wraps inside its column", () => {
		const md = "| a | b |\n| --- | --- |\n| x | kelime bazli kirpma calisiyor mu |";
		const rows = renderMarkdown(md, theme, 30);
		const text = rows.map((r) => stripAnsi(r)).join("\n");
		expect(text).toContain("kelime");
		expect(text).toContain("bazli");
		// No line exceeds the budget.
		for (const r of rows) expect(ansiVisibleWidth(r)).toBeLessThanOrEqual(30);
	});
	test("narrow width: multi-line cell keeps row alignment", () => {
		const md = "| a | b |\n| --- | --- |\n| first col | second col with several words |";
		const rows = renderMarkdown(md, theme, 34);
		// Every physical line of the data row sits between the header separator
		// and the bottom border, and carries both left and right borders.
		const dataRows = rows.slice(3, -1);
		expect(dataRows.length).toBeGreaterThanOrEqual(2);
		for (const r of dataRows) {
			const s = stripAnsi(r);
			expect(s.startsWith("|")).toBe(true);
			expect(s.endsWith("|")).toBe(true);
		}
	});
	test("no width: behaviour unchanged (content-sized columns)", () => {
		const md = "| name | age |\n| --- | --- |\n| Alice Copperfield | 30 |";
		const rows = renderMarkdown(md, theme);
		expect(stripAnsi(rows[3]!)).toBe("| Alice Copperfield | 30  |");
	});
	test("unbreakable long token hard-splits at column edge", () => {
		const md = "| a |\n| --- |\n| https://example.com/very/long/path/segment |";
		const rows = renderMarkdown(md, theme, 24);
		for (const r of rows) expect(ansiVisibleWidth(r)).toBeLessThanOrEqual(24);
		const text = rows.map((r) => stripAnsi(r)).join("");
		expect(text.replace(/[\s|+-]/g, "")).toContain("example.com");
	});
	test("cache returns identical output on second call", () => {
		const first = renderStreamedMarkdown("hello **world**", theme);
		const before = streamCacheStats();
		const second = renderStreamedMarkdown("hello **world**", theme);
		const after = streamCacheStats();
		expect(second).toEqual(first);
		expect(after.hits).toBe(before.hits + 1);
	});
	test("streaming unmatched ** does not render bold prematurely", () => {
		const rows = renderStreamedMarkdown("text **incomplete", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("text incomplete");
	});
	test("plain-path heading hides the hash and renders bold", () => {
		const rows = renderStreamedMarkdown("## Durum özeti", theme);
		expect(rows.length).toBe(1);
		expect(stripAnsi(rows[0]!)).toBe("Durum özeti");
		expect(rows[0]).not.toContain("#");
		expect(rows[0]).toContain("\x1b[1m");
	});
	test("plain-path hash-only line stays literal", () => {
		const rows = renderStreamedMarkdown("##", theme);
		expect(stripAnsi(rows[0]!)).toBe("##");
	});
});

describe("ansiVisibleWidth", () => {
	test("plain string width equals length", () => {
		expect(ansiVisibleWidth("hello")).toBe(5);
	});
	test("ANSI-painted string width strips escapes", () => {
		const painted = inlineMarkdown("**bold**", theme);
		expect(ansiVisibleWidth(painted)).toBe(4);
	});
	test("empty string", () => {
		expect(ansiVisibleWidth("")).toBe(0);
	});
});

describe("theme parity", () => {
	test("graphite and cobalt both render fences", () => {
		const g = renderMarkdown("```\ncode\n```", getTheme("graphite"));
		const c = renderMarkdown("```\ncode\n```", getTheme("cobalt"));
		expect(stripAnsi(g[0]!)).toBe("```");
		expect(stripAnsi(g[1]!)).toBe("  code");
		expect(stripAnsi(c[1]!)).toBe("  code");
	});
	test("non-codeBg theme renders fence without leading indent pad", () => {
		const rows = renderMarkdown("```\ncode\n```", getTheme("sakura"));
		expect(stripAnsi(rows[0]!)).toBe("```");
		expect(stripAnsi(rows[1]!)).toBe("code");
	});
});

describe("stray HTML normalization", () => {
	test("<br> becomes a line break, not literal text", () => {
		const rows = renderMarkdown("first<br>second", getTheme("graphite"))
			.map(stripAnsi)
			.filter((l) => l.trim() !== "");
		expect(rows).toEqual(["first", "second"]);
	});
	test("<br/> and <br /> variants also break lines", () => {
		for (const br of ["<br/>", "<br />", "<BR>"]) {
			const rows = renderMarkdown(`a${br}b`, getTheme("graphite"))
				.map(stripAnsi)
				.filter((l) => l.trim() !== "");
			expect(rows).toEqual(["a", "b"]);
		}
	});
	test("common inline tags are stripped to inner text", () => {
		const rows = renderMarkdown("<b>bold</b> and <em>em</em>", getTheme("graphite"))
			.map(stripAnsi);
		expect(rows.join(" ")).toContain("bold and em");
		expect(rows.join("")).not.toContain("<b>");
		expect(rows.join("")).not.toContain("</em>");
	});
});

describe("OSC 8 terminal hyperlinks", () => {
	test("emits OSC 8 sequences when FORCE_HYPERLINK=1", () => {
		const old = process.env.FORCE_HYPERLINK;
		try {
			process.env.FORCE_HYPERLINK = "1";
			const md = inlineMarkdown("[Google](https://google.com)", theme);
			expect(md).toContain("\x1b]8;;https://google.com\x1b\\");
			expect(md).toContain("\x1b]8;;\x1b\\");
			// ansiVisibleWidth must strip OSC 8 codes cleanly
			expect(ansiVisibleWidth(md)).toBe("Google (https://google.com)".length);
		} finally {
			if (old !== undefined) process.env.FORCE_HYPERLINK = old;
			else delete process.env.FORCE_HYPERLINK;
		}
	});

	test("emits OSC 8 for bare URLs when FORCE_HYPERLINK=1", () => {
		const old = process.env.FORCE_HYPERLINK;
		try {
			process.env.FORCE_HYPERLINK = "1";
			const md = inlineMarkdown("visit https://example.com/page.", theme);
			expect(md).toContain("\x1b]8;;https://example.com/page\x1b\\");
			expect(ansiVisibleWidth(md)).toBe("visit https://example.com/page.".length);

			const fileMd = inlineMarkdown("see file:///Users/dev/test.txt", theme);
			expect(fileMd).toContain("\x1b]8;;file:///Users/dev/test.txt\x1b\\");
			expect(ansiVisibleWidth(fileMd)).toBe("see file:///Users/dev/test.txt".length);
		} finally {
			if (old !== undefined) process.env.FORCE_HYPERLINK = old;
			else delete process.env.FORCE_HYPERLINK;
		}
	});

	test("large fenced code blocks use chunked cache cleanly and empty fence keeps body row", () => {
		const theme = getTheme("dark");
		const emptyFence = renderMarkdown("```ts\n```", theme);
		expect(emptyFence.length).toBeGreaterThanOrEqual(3);

		const lines = Array.from({ length: 45 }, (_, i) => `const v_${i} = ${i};`);
		const md = `\`\`\`ts\n${lines.join("\n")}\n\`\`\`\n\nTrailing prose.`;
		const first = renderMarkdown(md, theme, 80);
		const second = renderMarkdown(`${md} more`, theme, 80);
		expect(first.length).toBeGreaterThan(45);
		expect(second.slice(0, 47)).toEqual(first.slice(0, 47));
	});
});
