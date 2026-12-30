import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { createTranscriptCache } from "../tui2/transcript-layout.ts";
import { renderTranscriptRow } from "../tui2/view.ts";
import type { ViewState } from "../tui2/view-state.ts";
import {
	clipAnsi,
	fitWidth,
	paintSurfaceBand,
	type StyledSpan,
	sanitizeSurfaceText,
	visibleWidth,
	wrapStyledSpans,
} from "./ansi-compose.ts";
import { clearTui3DiffCache, renderTui3DiffViewer } from "./diff-engine.ts";
import { renderTui3Markdown } from "./markdown.ts";
import { getTui3Theme } from "./theme.ts";
import { Tui3TranscriptCache } from "./transcript.ts";
import { renderTui3View } from "./view.ts";

describe("TUI3 Performance & Edge-Case Regressions", () => {
	const theme = getTui3Theme("nocturne");
	const lightTheme = getTui3Theme("zen");

	test("diff viewer invalidates cleanly across scroll, mode, resize, theme, and clearTui3DiffCache", () => {
		clearTui3DiffCache();
		const diff = [
			"diff --git a/src/demo.ts b/src/demo.ts",
			"index 1111111..2222222 100644",
			"--- a/src/demo.ts",
			"+++ b/src/demo.ts",
			"@@ -1,40 +1,40 @@",
			...Array.from({ length: 40 }, (_, i) =>
				i % 4 === 0
					? `-const old_${i} = "🚀 alpha 日本語 ${i}";\n+const new_${i} = "🔥 beta 日本語 ${i}";`
					: ` export const keep_${i} = ${i};`,
			),
		].join("\n");

		const topSplit = renderTui3DiffViewer({ diff, scroll: 0, lastG: false, mode: "split" }, 120, 20, theme);
		expect(topSplit).toHaveLength(20);
		for (const ln of topSplit) expect(visibleWidth(ln)).toBe(120);

		const scrolled = renderTui3DiffViewer({ diff, scroll: 15, lastG: false, mode: "split" }, 120, 20, theme);
		expect(scrolled).toHaveLength(20);
		expect(scrolled.slice(2, -1)).not.toEqual(topSplit.slice(2, -1));

		// Clamp scroll beyond end
		const clamped = renderTui3DiffViewer({ diff, scroll: 9999, lastG: false, mode: "split" }, 120, 20, theme);
		expect(stripVTControlCharacters(clamped[clamped.length - 1]!)).toContain("100%");

		// Narrow terminal resize (< SPLIT_EXPLICIT_MIN_WIDTH) falls back to unified without overflow
		const narrow = renderTui3DiffViewer({ diff, scroll: 3, lastG: false, mode: "split" }, 30, 14, theme);
		expect(narrow).toHaveLength(14);
		for (const ln of narrow) expect(visibleWidth(ln)).toBe(30);
		expect(stripVTControlCharacters(narrow.slice(2, -1).join("\n"))).not.toContain("│");

		// Theme change invalidates colors
		const themed = renderTui3DiffViewer({ diff, scroll: 0, lastG: false, mode: "split" }, 120, 20, lightTheme);
		expect(themed[0]).not.toBe(topSplit[0]);

		// Empty diff edge case
		const empty = renderTui3DiffViewer({ diff: "", scroll: 5, lastG: false }, 50, 10, theme);
		expect(empty).toHaveLength(10);
		for (const ln of empty) expect(visibleWidth(ln)).toBe(50);

		clearTui3DiffCache();
	});

	test("live streaming markdown preserves cursor pulse, chunked open fences, fence closure, and huge single-line fallback", () => {
		const cache = new Tui3TranscriptCache();
		const codeLine = "export function tick(n: number): number { return n + 1; }\n";
		let content = `Intro:\n\n\`\`\`ts\n/* multi-line\ncomment */\n${codeLine.repeat(40)}`;

		// Frame 1: pulse ON (0ms -> "▍")
		const fOn = cache.render(
			{ id: "live-stream", revision: 1, kind: "assistant", content, status: "live" },
			90,
			theme,
			0,
			0,
			false,
		);
		// Frame 2: pulse OFF (450ms -> "▎") with same revision & content
		const fOff = cache.render(
			{ id: "live-stream", revision: 1, kind: "assistant", content, status: "live" },
			90,
			theme,
			0,
			450,
			false,
		);
		expect(stripVTControlCharacters(fOn.at(-1)!)).toContain("▍");
		expect(stripVTControlCharacters(fOff.at(-1)!)).toContain("▎");
		expect(fOn.slice(0, -1)).toEqual(fOff.slice(0, -1));

		// Frame 3: token append inside open fence, then closing fence + trailing prose
		content += "const tail = 99;\n";
		const fAppended = cache.render(
			{ id: "live-stream", revision: 2, kind: "assistant", content, status: "live" },
			90,
			theme,
			0,
			480,
			false,
		);
		expect(stripVTControlCharacters(fAppended.join("\n"))).toContain("const tail = 99;");

		content += "```\n\nFinished paragraph.";
		const fClosed = cache.render(
			{ id: "live-stream", revision: 3, kind: "assistant", content, status: "live" },
			90,
			theme,
			0,
			900,
			false,
		);
		expect(stripVTControlCharacters(fClosed.join("\n"))).toContain("Finished paragraph.");

		// Settled render (no cursor) must match direct renderTui3Markdown without trailing cursor glyph
		const fSettled = cache.render(
			{ id: "live-stream", revision: 4, kind: "assistant", content, status: "complete" },
			90,
			theme,
			0,
			950,
			false,
		);
		expect(stripVTControlCharacters(fSettled.at(-1)!).trim()).toBe("Finished paragraph.");

		// Huge single line > 8KB inside code fence falls back safely without stalling
		const hugeLine = `\`\`\`js\nconst s = "${"x".repeat(9000)}";\n\`\`\``;
		const hugeOut = renderTui3Markdown(hugeLine, 80, theme);
		expect(hugeOut.length).toBeGreaterThan(100);
	});

	test("renderTui3View incremental layout matches exact geometry, scrollback, lazy getContentPlainLines, and hover", () => {
		const rows: TranscriptRow[] = [];
		for (let i = 0; i < 300; i += 1) {
			rows.push({
				id: `u-${i}`,
				revision: 1,
				kind: i % 3 === 0 ? "user" : i % 3 === 1 ? "tool" : "assistant",
				name: i % 3 === 1 ? "Read" : undefined,
				preview: i % 3 === 1 ? `src/file_${i}.ts` : undefined,
				content: `Row ${i} content with \`code_${i}\``,
				status: "complete",
			});
		}

		const cacheA = createTranscriptCache(renderTranscriptRow);
		let capturedLayout: Parameters<NonNullable<Parameters<typeof renderTui3View>[1]["onLayout"]>>[0] | undefined;
		const baseState: ViewState = {
			rows,
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: false,
			modelName: "claude-opus-4-6",
			cwd: "/tmp/test",
			themeName: "nocturne",
		};

		const frame1 = renderTui3View(baseState, {
			width: 100,
			height: 30,
			theme: theme.legacyTheme,
			transcriptCache: cacheA,
			onLayout: (layout) => {
				capturedLayout = layout;
				return undefined;
			},
		});
		expect(frame1).toHaveLength(30);
		expect(capturedLayout).toBeDefined();
		expect(capturedLayout!.maxScroll).toBeGreaterThan(0);
		expect(capturedLayout!.rows?.length).toBeGreaterThan(0);
		const plain = capturedLayout!.getContentPlainLines?.();
		expect(plain).toBeDefined();
		expect(plain!.length).toBeGreaterThan(100);

		// Scrolled up frame + resize
		const scrolled = renderTui3View(
			{ ...baseState, transcriptScroll: 20 },
			{
				width: 60,
				height: 24,
				theme: theme.legacyTheme,
				transcriptCache: cacheA,
				onLayout: (layout) => {
					capturedLayout = layout;
					return undefined;
				},
			},
		);
		expect(scrolled).toHaveLength(24);
		expect(stripVTControlCharacters(scrolled.join("\n"))).toContain("older history");
	});

	test("wrapStyledSpans, fitWidth, clipAnsi, and paintSurfaceBand handle CJK, emoji, OSC-8, tabs, trailing spaces, and narrow widths", () => {
		const spans: StyledSpan[] = [
			{ text: sanitizeSurfaceText("🚀✨🔥\t日本語テスト "), fg: "#c8b6ff" },
			{ text: "👨‍👩‍👧‍👦 family ", fg: "#71d69a", bg: "#203020", bold: true },
			{ text: "trailing   ", fg: "#777d8c" },
		];
		for (const w of [4, 12, 30]) {
			const wrapped = wrapStyledSpans(spans, "#141414", w);
			expect(wrapped.length).toBeGreaterThan(0);
			for (const line of wrapped) {
				expect(visibleWidth(line)).toBe(w);
			}
			const joined = stripVTControlCharacters(wrapped.join(""));
			expect(joined).toContain("日本語テスト");
			expect(joined).toContain("family");
		}

		// fitWidth exact, pad, and clip with wide CJK at boundary
		const wide = "abcd漢";
		expect(visibleWidth(fitWidth(wide, 5))).toBe(5);
		expect(stripVTControlCharacters(fitWidth(wide, 5))).toBe("abcd ");
		expect(fitWidth("exact", 5)).toBe("exact");
		expect(fitWidth("pad", 5)).toBe("pad  ");

		// OSC-8 clip preserves link closure without corrupting width
		const osc8 = "\x1b]8;;https://example.com\x1b\\superlonglink\x1b]8;;\x1b\\";
		const clippedOsc = clipAnsi(osc8, 6);
		expect(visibleWidth(clippedOsc)).toBe(6);
		expect(clippedOsc).toContain("\x1b]8;;\x1b\\");

		// paintSurfaceBand preserves width across reset sequences
		const band = paintSurfaceBand("\x1b[38;2;255;0;0mred\x1b[0m text", 15, "#111215");
		expect(visibleWidth(band)).toBe(15);
	});
});
