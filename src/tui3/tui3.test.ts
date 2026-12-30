import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createFrameWriter } from "../interactive-core/frame-writer.ts";
import { createTurnState, type TranscriptRow } from "../interactive-core/turn-state.ts";
import { buildActivityStream } from "../tui2/activity-model.ts";
import { AnsiScreen } from "../tui2/ansi-screen.ts";
import { renderInsightsPanel } from "../tui2/insights-panel.ts";
import { handleMouseEvent, initialMouseDragState } from "../tui2/mouse-handler.ts";
import { toolPreview } from "../tui2/shared/reducer.ts";
import { LOGO_LINES } from "../tui2/view.ts";
import type {
	InsightsPanelHitMap,
	SessionPickerHitMap,
	SessionTabsHitMap,
	ViewState,
	WireHitMap,
} from "../tui2/view-state.ts";
import { composeWireSendInput } from "../tui2/view-wire-dock.ts";
import { removeSessionTab, syncSessionTabs } from "../tui2/welcome-sessions.ts";
import { bgSgr, fgSgr, parseRgb, visibleWidth } from "./ansi-compose.ts";
import {
	buildContextToolDiff,
	clearTui3DiffCache,
	computeIntraLineWordRanges,
	detectDiffLanguage,
	highlightBlockToSpanLines,
	renderTui3DiffViewer,
	renderTui3InlineDiff,
	resolveRandomDiffMode,
} from "./diff-engine.ts";
import { renderTui3InsightsPanel, tui3InsightsMaxScroll } from "./insights-panel.ts";
import { renderTui3Markdown } from "./markdown.ts";
import {
	renderTui3ActivityBar,
	renderTui3Permission,
	renderTui3Question,
	renderTui3SessionConflict,
	renderTui3ShellCommandRail,
	renderTui3ToolOverlay,
} from "./overlays.ts";
import {
	renderTui3AttachmentBar,
	renderTui3AutocompleteMenu,
	renderTui3ClosedSummary,
	renderTui3Composer,
	renderTui3Footer,
	renderTui3SessionHeader,
	renderTui3ThemePicker,
	renderTui3Welcome,
} from "./shell.ts";
import {
	getTui3Theme,
	loadTui3ThemeName,
	saveTui3ThemeName,
	tui3ThemeNames,
} from "./theme.ts";
import {
	renderShimmerLabel,
	renderThoughtScannerBar,
	renderTui3ActivityStatus,
	renderTui3Thinking,
} from "./thought-light.ts";
import { isInlineToolRow, renderTui3ToolRow } from "./tool-cards.ts";
import { renderTui3Row, Tui3TranscriptCache } from "./transcript.ts";
import { renderTui3View } from "./view.ts";

function baseViewState(overrides: Partial<ViewState> = {}): ViewState {
	return {
		rows: [],
		hiddenRows: 0,
		input: "",
		cursor: 0,
		busy: false,
		modelName: "claude-opus-4-6",
		cwd: "/tmp/nakata-demo",
		themeName: "nocturne",
		...overrides,
	};
}

function makeRow(partial: Partial<TranscriptRow>): TranscriptRow {
	return {
		id: partial.id ?? "row-1",
		revision: partial.revision ?? 1,
		kind: partial.kind ?? "assistant",
		content: partial.content ?? "",
		status: partial.status ?? "complete",
		...partial,
	};
}

describe("TUI3 Theme & Surface System", () => {
	test("provides nocturne default and elevates classic themes without mutating TUI2 theme file", () => {
		const theme = getTui3Theme("nocturne");
		expect(theme.name).toBe("nocturne");
		expect(theme.mode).toBe("dark");
		expect(theme.legacyTheme.screenBg).toBe(theme.canvasBg);
		expect(tui3ThemeNames().slice(0, 7)).toEqual([
			"nocturne",
			"nocturne-jade",
			"nocturne-plum",
			"nocturne-crimson",
			"nocturne-cobalt",
			"nocturne-ember",
			"daylight",
		]);
		for (const darkName of ["nocturne-jade", "nocturne-plum", "nocturne-crimson"]) {
			const variant = getTui3Theme(darkName);
			expect(variant.mode).toBe("dark");
			expect(variant.legacyTheme.screenBg).toBe(variant.canvasBg);
		}
		expect(tui3ThemeNames()).toContain("graphite");
		expect(tui3ThemeNames()).toContain("ledger");
		expect(getTui3Theme("ledger").panelBg).toBeTruthy();

		const tempHome = mkdtempSync(join(tmpdir(), "nakata-tui3-theme-"));
		try {
			expect(loadTui3ThemeName(tempHome)).toBe("eva");
			expect(saveTui3ThemeName("nocturne-jade", tempHome)).toBe(true);
			expect(loadTui3ThemeName(tempHome)).toBe("nocturne-jade");
			expect(saveThemeRejectsUnknown(tempHome)).toBe(false);
		} finally {
			rmSync(tempHome, { recursive: true, force: true });
		}
	});
});

function saveThemeRejectsUnknown(home: string): boolean {
	return saveTui3ThemeName("nonexistent-theme-xyz", home);
}

describe("TUI3 Diff Engine (syntax + word pills + split/unified)", () => {
	test("detects languages cleanly and preserves multi-line syntax state", () => {
		expect(detectDiffLanguage("src/tui3/diff-engine.ts:12-40")).toBe("typescript");
		expect(detectDiffLanguage("scripts/run.py")).toBe("python");
		const theme = getTui3Theme("nocturne");
		const spans = highlightBlockToSpanLines(
			["/* block comment", "   still comment */", "const x = 42;"],
			"typescript",
			theme,
			theme.textPrimary,
		);
		expect(spans).toHaveLength(3);
		expect(spans[1]!.some((s) => s.fg === theme.syntax.comment)).toBe(true);
		expect(spans[2]!.some((s) => s.fg === theme.syntax.keyword)).toBe(true);
		expect(spans[2]!.some((s) => s.fg === theme.syntax.number)).toBe(true);
	});

	test("buildContextToolDiff retains surrounding unchanged context lines and hunk headers", () => {
		const patch = buildContextToolDiff("Edit", {
			file_path: "src/app.ts",
			old_string: "line1\nline2\nconst a = 1;\nline4\nline5",
			new_string: "line1\nline2\nconst a = 2;\nline4\nline5",
		});
		expect(patch).toContain("@@");
		expect(patch).toContain(" line2");
		expect(patch).toContain("-const a = 1;");
		expect(patch).toContain("+const a = 2;");
		expect(patch).toContain(" line4");
	});

	test("computes intra-line word ranges and paints syntax fg + word-pill bg together", () => {
		clearTui3DiffCache();
		const { delRanges, addRanges } = computeIntraLineWordRanges(
			"const port = 3000;",
			"const port = 8080;",
		);
		expect(delRanges).toEqual([{ start: 13, end: 17 }]);
		expect(addRanges).toEqual([{ start: 13, end: 17 }]);

		const theme = getTui3Theme("nocturne");
		const diff = "@@ -1,1 +1,1 @@\n-const port = 3000;\n+const port = 8080;";
		const unified = renderTui3InlineDiff(diff, "src/server.ts", 90, theme, false);
		expect(unified.length).toBeGreaterThanOrEqual(3);
		const joined = unified.join("\n");
		expect(joined).toContain(bgSgr(theme.diffAddWordBg));
		expect(joined).toContain(bgSgr(theme.diffDelWordBg));
		expect(joined).toContain(fgSgr(theme.syntax.keyword));
		expect(joined).toContain(fgSgr(theme.syntax.number));
	});

	test("adapts between side-by-side split view on wide terminals and unified view on narrow ones", () => {
		clearTui3DiffCache();
		const theme = getTui3Theme("nocturne");
		const diff = "@@ -10,3 +10,3 @@\n const a = 1;\n-const b = 2;\n+const b = 99;\n const c = 3;";
		const wide = renderTui3InlineDiff(diff, "src/math.ts", 130, theme);
		const narrow = renderTui3InlineDiff(diff, "src/math.ts", 80, theme);
		// Split renders paired del/add on the same row separated by │, so fewer rows than unified.
		expect(wide.length).toBeLessThan(narrow.length);
		expect(stripVTControlCharacters(wide[1]!)).toContain("│");
		expect(visibleWidth(wide[1]!)).toBe(130);
		expect(visibleWidth(narrow[1]!)).toBe(80);
	});

	test("renderTui3DiffViewer displays multi-file stats and viewport", () => {
		const theme = getTui3Theme("nocturne");
		const rawDiff = [
			"diff --git a/src/a.ts b/src/a.ts",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -1,2 +1,2 @@",
			"-const oldVal = 1;",
			"+const newVal = 2;",
			" export {};",
		].join("\n");
		const lines = renderTui3DiffViewer({ diff: rawDiff, scroll: 0, lastG: false }, 124, 14, theme);
		expect(lines).toHaveLength(14);
		const plain = stripVTControlCharacters(lines.join("\n"));
		expect(plain).toContain("GIT DIFF");
		expect(plain).toContain("src/a.ts");
		expect(plain).toContain("+1 -1");
		expect(plain).toContain("split");
	});
});

describe("TUI3 Thought Light & Live Reasoning", () => {
	test("scanner beam sweeps smoothly over time and adapts palette per cognitive mode", () => {
		const theme = getTui3Theme("nocturne");
		const t0 = renderThoughtScannerBar(0, "thinking", theme, 10);
		const tMid = renderThoughtScannerBar(375, "thinking", theme, 10);
		const tEnd = renderThoughtScannerBar(750, "thinking", theme, 10);
		expect(t0).not.toBe(tMid);
		expect(tMid).not.toBe(tEnd);
		expect(visibleWidth(t0)).toBe(10);
		expect(stripVTControlCharacters(t0)).toMatch(/[✦+]/);

		const toolScan = renderThoughtScannerBar(250, "tool", theme, 10);
		expect(toolScan).not.toBe(tMid);

		const shimmer = renderShimmerLabel("Thinking", 400, "thinking", theme);
		expect(stripVTControlCharacters(shimmer)).toBe("Thinking");
		expect(shimmer).toContain("\x1b[1m");
	});

	test("live thinking starts collapsed by default and expands only when explicitly opened", () => {
		const theme = getTui3Theme("nocturne");
		const liveRow = makeRow({
			id: "think-1",
			kind: "thinking",
			status: "live",
			createdAt: 1000,
			collapsed: true,
			content: "line one\nline two\nline three\nline four with `code`",
		});
		const liveCollapsed = renderTui3Thinking(liveRow, 80, theme, 2500);
		expect(liveCollapsed).toHaveLength(1);
		const collapsedPlain = stripVTControlCharacters(liveCollapsed[0]!);
		expect(collapsedPlain).toContain("Thinking…");
		expect(collapsedPlain).toContain("▸");
		expect(collapsedPlain).not.toContain("line four");

		const liveExpanded = renderTui3Thinking({ ...liveRow, collapsed: false }, 80, theme, 2500);
		const expandedPlain = stripVTControlCharacters(liveExpanded.join("\n"));
		expect(expandedPlain).toContain("Thinking");
		expect(expandedPlain).toContain("▾");
		expect(expandedPlain).toContain("line four with code");
		expect(expandedPlain).toContain("▎");

		const settledCollapsed = renderTui3Thinking(
			{ ...liveRow, status: "complete", durationMs: 2400, collapsed: true },
			80,
			theme,
			3500,
		);
		expect(settledCollapsed).toHaveLength(1);
		expect(stripVTControlCharacters(settledCollapsed[0]!)).toContain("Thought");
		expect(stripVTControlCharacters(settledCollapsed[0]!)).toContain("2.4s");
		expect(stripVTControlCharacters(settledCollapsed[0]!)).toMatch(/^\s*▎\s*\+ Thought/);
	});

	test("live thinking header spins a braille frame and settles without one", () => {
		const theme = getTui3Theme("nocturne");
		const liveRow = makeRow({
			id: "think-spin",
			kind: "thinking",
			status: "live",
			createdAt: 0,
			collapsed: true,
			content: "",
		});
		const frame0 = stripVTControlCharacters(renderTui3Thinking(liveRow, 80, theme, 0)[0]!);
		const frame1 = stripVTControlCharacters(renderTui3Thinking(liveRow, 80, theme, 80)[0]!);
		expect(frame0).toContain("⠋ Thinking…");
		expect(frame1).toContain("⠙ Thinking…");
		expect(frame0).not.toBe(frame1);

		const expanded = stripVTControlCharacters(
			renderTui3Thinking({ ...liveRow, collapsed: false }, 80, theme, 80).join("\n"),
		);
		expect(expanded).toContain("⠙ Thinking…");

		const settled = stripVTControlCharacters(
			renderTui3Thinking({ ...liveRow, status: "complete", durationMs: 1200 }, 80, theme, 5000).join("\n"),
		);
		expect(settled).not.toContain("⠙");
		expect(settled).not.toContain("⠋");
	});

	test("eva thinking shimmer, header, and inline highlights use pastel yellow accentThinking instead of white", () => {
		const eva = getTui3Theme("eva");
		expect(eva.accentThinking).toBe("#e5c07b");

		const shimmer = renderShimmerLabel("Thinking…", 600, "thinking", eva);
		expect(shimmer).not.toContain("38;2;255;244;232m");
		expect(shimmer).not.toContain("38;2;232;232;232m");
		expect(shimmer).toMatch(/38;2;2\d\d;1\d\d;1\d\dm|38;2;189;162;113m/);

		const row = makeRow({
			id: "eva-think",
			kind: "thinking",
			status: "complete",
			durationMs: 1400,
			collapsed: false,
			content: "**Checking files** with `thought-light.ts`",
		});
		const expanded = renderTui3Thinking(row, 80, eva, 5000).join("\n");
		expect(expanded).toContain("38;2;229;192;123m");
		expect(expanded).not.toContain("38;2;240;240;240m");
		expect(expanded).not.toContain("38;2;232;232;232m");
		expect(stripVTControlCharacters(expanded)).toContain("Checking files with thought-light.ts");
	});

	test("activity status bar renders knight-rider scanner, target, and esc interrupt hint", () => {
		const theme = getTui3Theme("nocturne");
		const lines = renderTui3ActivityStatus({
			busy: true,
			elapsedMs: 3400,
			animationTimeMs: 3400,
			verb: "Editing",
			target: "src/tui3/diff-engine.ts",
			mode: "edit",
			width: 96,
			theme,
		});
		expect(lines).toHaveLength(1);
		const plain = stripVTControlCharacters(lines.join("\n"));
		expect(plain).toContain("Editing src/tui3/diff-engine.ts");
		expect(plain).toContain("3.4s");
		expect(plain).toContain("esc interrupt");
	});
});

describe("TUI3 Two-Tier Tool Cards, Markdown & Row Memoization", () => {
	test("tier-1 inline tools stay single-line while tier-2 edit tools embed rich diff cards", () => {
		const theme = getTui3Theme("nocturne");
		const readRow = makeRow({
			id: "r1",
			kind: "tool",
			name: "Read",
			preview: "src/tui3/theme.ts",
			content: "a\nb\nc",
			durationMs: 120,
		});
		expect(isInlineToolRow(readRow)).toBe(true);
		const readLines = renderTui3ToolRow(readRow, 90, theme, false);
		expect(readLines).toHaveLength(1);
		expect(stripVTControlCharacters(readLines[0]!)).toContain("Read src/tui3/theme.ts");
		expect(stripVTControlCharacters(readLines[0]!)).toContain("3 lines");

		const editRow = makeRow({
			id: "e1",
			kind: "tool",
			name: "Edit",
			preview: "src/tui3/theme.ts",
			diff: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
			durationMs: 320,
		});
		expect(isInlineToolRow(editRow)).toBe(false);
		const editLines = renderTui3ToolRow(editRow, 120, theme, false);
		expect(editLines.length).toBeGreaterThan(4);
		const editPlain = stripVTControlCharacters(editLines.join("\n"));
		expect(editPlain).toContain("← Edit src/tui3/theme.ts");
		expect(editPlain).toContain("typescript");
		expect(editPlain).toContain("+1");
		expect(editPlain).toContain("-1");
	});

	test("markdown renders fenced code cards, tables, and live streaming cursor cleanly", () => {
		const theme = getTui3Theme("nocturne");
		const md = [
			"# Heading",
			"",
			"Inline `token` and **bold** text.",
			"",
			"```ts",
			"const answer = 42;",
			"```",
			"",
			"| Col A | Col B |",
			"| ----- | ----- |",
			"| one   | two   |",
		].join("\n");
		const lines = renderTui3Markdown(md, 72, theme);
		const plain = stripVTControlCharacters(lines.join("\n"));
		expect(plain).toContain("Heading");
		expect(plain).toContain("token");
		expect(plain).toContain("const answer = 42;");
		expect(plain).not.toContain("┌");
		expect(plain).toContain("─");
		expect(plain).toContain("Col A");
		expect(plain).toContain("one");
		expect(plain).toContain("two");

		const wrappedTable = stripVTControlCharacters(
			renderTui3Markdown(
				[
					"| Feature | Behavior Description |",
					"| ------- | -------------------- |",
					"| Tables  | Wraps long multi-word sentences across clean borderless columns without ellipsis clipping |",
				].join("\n"),
				48,
				theme,
			).join("\n"),
		);
		expect(wrappedTable).not.toContain("…");
		expect(wrappedTable).toContain("ellipsis");
		expect(wrappedTable).toContain("clipping");

		const liveAssistant = makeRow({
			id: "a1",
			kind: "assistant",
			status: "live",
			content: "Streaming response",
		});
		const streamLines = renderTui3Row(liveAssistant, 60, theme, 0, 100);
		expect(stripVTControlCharacters(streamLines[0]!)).toContain("▍");
	});

	test("transcript cache reuses identical output for settled rows across animation ticks", () => {
		const theme = getTui3Theme("nocturne");
		const cache = new Tui3TranscriptCache();
		const settled = makeRow({
			id: "settled-edit",
			kind: "tool",
			name: "Edit",
			preview: "src/a.ts",
			diff: "-old\n+new",
		});
		cache.beginFrame();
		const first = cache.render(settled, 100, theme, 0, 100, false);
		cache.endFrame();

		cache.beginFrame();
		const second = cache.render(settled, 100, theme, 0, 200, false);
		cache.endFrame();

		expect(second).toBe(first);
	});
});

describe("TUI3 Full Frame Viewport & AnsiScreen Verification", () => {
	test("renders complete terminal frames into AnsiScreen at exact dimensions", () => {
		const theme = getTui3Theme("nocturne");
		const state = baseViewState({
			busy: true,
			busyElapsedMs: 1800,
			animationTimeMs: 1800,
			contextTokens: 12_000,
			contextLimit: 100_000,
			sessionDiff: { add: 14, del: 3 },
			rows: [
				makeRow({ id: "u1", kind: "user", content: "Fix the diff view" }),
				makeRow({ id: "t1", kind: "tool", name: "Read", preview: "src/app.ts", content: "1\n2\n3\n4" }),
				makeRow({
					id: "t2",
					kind: "tool",
					name: "Edit",
					preview: "src/app.ts",
					diff: "@@ -1,2 +1,2 @@\n-const x = 1;\n+const x = 2;\n export { x };",
				}),
				makeRow({ id: "a1", kind: "assistant", status: "live", content: "Updated `x` cleanly." }),
			],
		});

		const width = 120;
		const height = 28;
		const lines = renderTui3View(state, { width, height, theme: theme.legacyTheme });
		expect(lines).toHaveLength(height);
		for (let i = 0; i < lines.length; i++) {
			expect(visibleWidth(lines[i]!)).toBe(i === lines.length - 1 ? width - 1 : width);
		}

		const screen = new AnsiScreen(width, height);
		const writer = createFrameWriter({
			output: {
				write: (chunk) => {
					screen.write(chunk);
					return true;
				},
				on: () => {},
				off: () => {},
			},
			synchronized: true,
			onClose: () => {},
			onError: () => {},
		});
		writer.writeFrame({
			version: 1,
			lines,
			cursor: { row: height, col: 0, visible: false },
		});
		writer.dispose();
		const snapshot = screen.snapshot().rows.join("\n");
		expect(snapshot).toContain("› Fix the diff view");
		expect(snapshot).not.toContain("▌ YOU");
		expect(snapshot).toContain("╭");
		expect(snapshot).toContain("╰");
		expect(snapshot).toContain("▎");
		expect(snapshot).toContain("●");
		expect(snapshot).toContain("12%");
		expect(snapshot).not.toContain("╹▀");
		expect(snapshot).toContain("Edit src/app.ts");
		expect(snapshot).toContain("typescript");
		expect(snapshot).toContain("Updated x cleanly.");
		expect(snapshot).toContain("esc interrupt");
		expect(snapshot).toContain("nocturne");
	});

	test("hovering one tool card highlights only that card, never unrelated cards", () => {
		const theme = getTui3Theme("nocturne");
		const baseState = baseViewState({
			rows: [
				makeRow({ id: "u1", kind: "user", content: "Check files" }),
				makeRow({ id: "e1", kind: "tool", name: "Edit", preview: "src/a.ts", diff: "-a\n+b" }),
				makeRow({ id: "e2", kind: "tool", name: "Edit", preview: "src/b.ts", diff: "-c\n+d" }),
			],
		});
		const unhovered = renderTui3View(baseState, { width: 100, height: 30, theme: theme.legacyTheme });
		const targetRowIdx = unhovered.findIndex((ln) => stripVTControlCharacters(ln).includes("src/a.ts"));
		expect(targetRowIdx).toBeGreaterThan(0);

		const hovered = renderTui3View(
			{ ...baseState, hoveredOutputRow: targetRowIdx + 1 },
			{ width: 100, height: 30, theme: theme.legacyTheme },
		);
		const secondRowIdx = hovered.findIndex((ln) => stripVTControlCharacters(ln).includes("src/b.ts"));
		expect(hovered[targetRowIdx]).toContain(bgSgr(theme.hoverBg));
		expect(hovered[secondRowIdx]).not.toContain(bgSgr(theme.hoverBg));
	});

	test("theme picker filters themes cleanly", () => {
		const theme = getTui3Theme("nocturne");
		const picker = {
			names: tui3ThemeNames(),
			current: "nocturne",
			selected: 0,
			query: "cobalt",
		};
		const rendered = stripVTControlCharacters(renderTui3ThemePicker(picker, 80, theme).join("\n"));
		expect(rendered).toContain("nocturne-cobalt");
		expect(rendered).not.toContain("daylight");
	});

	test("theme picker search for eva matches only eva themes, not '(elevated)' labels", () => {
		const theme = getTui3Theme("nocturne");
		const names = tui3ThemeNames();
		const picker = {
			names,
			current: "nocturne",
			selected: 0,
			query: "eva",
		};
		const rendered = stripVTControlCharacters(renderTui3ThemePicker(picker, 80, theme).join("\n"));
		expect(rendered).toContain(`(3/${names.length})`);
		expect(rendered).toContain("eva-v2");
		expect(rendered).toContain("eva-op");
		expect(rendered).not.toContain("ledger");
		expect(rendered).not.toContain("graphite");
	});

	test("welcome canvas keeps Nakata Braille logo without block-text wordmark, drops Nocturne Studio, and avoids diamonds", () => {
		const theme = getTui3Theme("nocturne");
		const welcomeLines = renderTui3Welcome(undefined, 90, theme, "claude-opus-4-6", "/repo");
		const welcome = stripVTControlCharacters(welcomeLines.join("\n"));
		expect(welcome).toContain("⣠⡾⠟⠛⢷⣄");
		expect(welcome).not.toContain("█▄ █ ▄▀▄");
		expect(welcome).toContain("claude-opus-4-6");
		expect(welcome).toContain("/repo");
		expect(welcome).not.toContain("Nocturne Studio");
		expect(welcome).not.toMatch(/[◆◇◈♦◊❖]/);
		expect(welcome).toContain("/theme");
		expect(welcome).toContain("/diff");
		expect(welcome).toContain("/resume");
		for (const ln of welcomeLines) {
			expect(visibleWidth(ln)).toBe(90);
		}

		const stacked = stripVTControlCharacters(
			renderTui3Welcome(undefined, 44, theme, "claude-opus-4-6", "/repo", undefined, 20).join("\n"),
		);
		expect(stacked).toContain("⣠⡾⠟⠛⢷⣄");
		expect(stacked).not.toContain("█▄ █ ▄▀▄");
		expect(stacked).not.toContain("Nocturne Studio");

		// Legacy block-text boot banner stays suppressed in TUI3 even after messages start.
		const postMessageFrame = stripVTControlCharacters(
			renderTui3View(
				baseViewState({
					rows: [
						makeRow({
							id: "boot-1",
							kind: "system",
							content: `${LOGO_LINES.join("\n")}\nnakata model-x · /repo\nType /help for commands.`,
						}),
						makeRow({ id: "u1", kind: "user", content: "hello" }),
					],
				}),
				{ width: 90, height: 22, theme: theme.legacyTheme },
			).join("\n"),
		);
		expect(postMessageFrame).toContain("hello");
		expect(postMessageFrame).not.toContain(LOGO_LINES[0]!);

		const closed = stripVTControlCharacters(
			renderTui3ClosedSummary(
				null,
				{ tone: "ok", label: "done", elapsedMs: 1800 },
				80,
				theme,
				"claude-opus-4-6",
			).join("\n"),
		);
		expect(closed).toContain("● Nakata · claude-opus-4-6 · 1.8s");

		const welcomeWithWire = stripVTControlCharacters(
			renderTui3View(
				baseViewState({
					recentSessions: [],
					rows: [],
					wireAgents: [{ id: "p1", hostname: "peer-1", status: "online", live: "idle" }],
				}),
				{ width: 96, height: 26, theme: theme.legacyTheme },
			).join("\n"),
		);
		expect(welcomeWithWire).toContain("● peers · 1 online");
		expect(welcomeWithWire).not.toMatch(/[◆◇◈♦◊❖]/);

		const steeredUser = stripVTControlCharacters(
			renderTui3Row(
				makeRow({ id: "u-steer", kind: "user", content: "stop and answer first", steered: true }),
				80,
				theme,
			).join("\n"),
		);
		expect(steeredUser).toContain("↳ stop and answer first");
		expect(steeredUser).not.toContain("↳ steered");
	});

	test("plan checklists, Write previews, fleet seals, and session headers render natively in TUI3", () => {
		const theme = getTui3Theme("nocturne");
		const planRow = makeRow({
			id: "plan-1",
			kind: "tool",
			name: "Plan",
			planItems: [
				{ text: "Audit theme contrast", status: "completed" },
				{ text: "Add session header bar", status: "in_progress" },
				{ text: "Deploy release", status: "pending" },
			],
		});
		const planText = stripVTControlCharacters(renderTui3Row(planRow, 80, theme).join("\n"));
		expect(planText).toContain("● Plan");
		expect(planText).toContain("1/3 done");
		expect(planText).toContain("✓ Audit theme contrast");
		expect(planText).toContain("▸ Add session header bar");
		expect(planText).toContain("○ Deploy release");

		const writeRow = makeRow({
			id: "write-1",
			kind: "tool",
			name: "Write",
			preview: "src/helper.ts",
			content: "export const ok = true;\n",
		});
		const writeRaw = renderTui3ToolRow(writeRow, 90, theme, false).join("\n");
		expect(stripVTControlCharacters(writeRaw)).toContain("Write src/helper.ts");
		expect(stripVTControlCharacters(writeRaw)).toContain("export const ok = true;");
		expect(writeRaw).toContain(fgSgr(theme.syntax.keyword));

		const fleetRow = makeRow({
			id: "fleet-1",
			kind: "system",
			content: "● ⚡ zeus · 2 workers\n  ✓ alpha done\n  ✗ beta failed",
		});
		const fleetPlain = stripVTControlCharacters(renderTui3Row(fleetRow, 80, theme).join("\n"));
		expect(fleetPlain).toContain("● ⚡ zeus · 2 workers");
		expect(fleetPlain).toContain("✓ alpha done");

		const state = baseViewState({
			needsYou: 2,
			customStatus: "ready",
			permissionMode: "bypassPermissions",
			activeScheduleBadge: "1 sched @03:15 · 1 cron",
			sessionDiff: { add: 7, del: 1 },
			contextTokens: 20_000,
			contextLimit: 100_000,
			rows: [makeRow({ id: "u1", kind: "user", content: "Refine TUI3 layout" })],
		});
		const headerPlain = stripVTControlCharacters(renderTui3SessionHeader(state, 100, theme, 45).join("\n"));
		expect(headerPlain).toContain("● Refine TUI3 layout");
		expect(headerPlain).not.toContain("+7 -1");
		expect(headerPlain).not.toContain("ctx 20%");
		expect(headerPlain).not.toContain("bypass");
		expect(headerPlain).toContain("↑ 45%");

		const composerPlain = stripVTControlCharacters(
			renderTui3Composer({
				input: "",
				cursor: 0,
				width: 100,
				theme,
				permissionMode: "bypassPermissions",
				modelName: "claude-opus-4-6",
				contextTokens: 20_000,
				contextLimit: 100_000,
				sessionDiff: { add: 7, del: 1 },
			}).join("\n"),
		);
		expect(composerPlain).toContain("+7 -1");
		expect(composerPlain).toContain("ctx 20%");

		const footerPlain = stripVTControlCharacters(renderTui3Footer(state, 120, theme).join("\n"));
		expect(footerPlain).toContain("● Needs You (2)");
		expect(footerPlain).toContain("ready");
		expect(footerPlain).toContain("⏱ 1 sched @03:15 · 1 cron");
		expect(footerPlain).not.toContain("+7 -1");
	});

	test("autocomplete menu scrolls past item 8, attachment chips match remove hitbox, and mouse click folds TUI3 headers", () => {
		const theme = getTui3Theme("nocturne");
		const matches = Array.from({ length: 14 }, (_, i) => `file-${i}.ts`);
		const menuOut = stripVTControlCharacters(
			renderTui3AutocompleteMenu(
				{
					kind: "file",
					mentionDir: "src/tui3",
					matches,
					descriptions: new Map(),
					selected: 11,
				},
				90,
				theme,
			).join("\n"),
		);
		expect(menuOut).toContain("@src/tui3/file-11.ts");
		expect(menuOut).not.toContain("@src/tui3/file-0.ts");
		expect(menuOut).toContain("Tab to complete");

		const chipsRaw = renderTui3AttachmentBar(
			[
				{
					kind: "image",
					name: "shot.png",
					path: "/Users/dev/Desktop/shot.png",
					mediaType: "image/png",
					width: 2560,
					height: 1440,
					sizeBytes: 1_258_291,
				},
			],
			80,
			theme,
		);
		for (const ln of chipsRaw) expect(visibleWidth(ln)).toBe(80);
		const chipsPlain = stripVTControlCharacters(chipsRaw.join("\n"));
		expect(chipsPlain).toContain("Image #1 · PNG · 2560x1440 · 1.2 MB · shot.png");
		expect(chipsPlain).toContain("[× remove]");
		expect(chipsPlain).toContain("Format: PNG");
		expect(chipsPlain).toContain("Dimensions: 2560 x 1440");
		expect(chipsPlain).toContain("Size: 1.2 MB");
		expect(chipsPlain).toContain("Path: /Users/…/shot.png");

		const narrowChipsPlain = stripVTControlCharacters(
			renderTui3AttachmentBar(
				[
					{
						kind: "image",
						name: "very-long-screenshot-filename-that-must-truncate.png",
						path: "/Users/dev/Desktop/very-long-screenshot-filename-that-must-truncate.png",
						mediaType: "image/png",
						width: 2560,
						height: 1440,
						sizeBytes: 1_258_291,
					},
				],
				48,
				theme,
			).join("\n"),
		);
		expect(narrowChipsPlain.split("\n")[0]).toContain("Image #1");
		expect(narrowChipsPlain.split("\n")[0]).toContain("[× remove]");

		const userAttachPlain = stripVTControlCharacters(
			renderTui3Row(
				makeRow({
					id: "u-img",
					kind: "user",
					content: "inspect [Image #1]",
					attachments: [
						{
							kind: "image",
							name: "shot.png",
							path: "/Users/dev/Desktop/shot.png",
							mediaType: "image/png",
							width: 2560,
							height: 1440,
							sizeBytes: 1_258_291,
						},
					],
				}),
				80,
				theme,
			).join("\n"),
		);
		expect(userAttachPlain).toContain("Image #1 · PNG · 2560x1440 · 1.2 MB · shot.png");
		expect(userAttachPlain).toContain("Path: /Users/…/shot.png");

		const settledThink = stripVTControlCharacters(
			renderTui3Thinking(
				makeRow({ id: "t-fold", kind: "thinking", status: "complete", content: "deep thought", durationMs: 1200, collapsed: true }),
				80,
				theme,
				2000,
			)[0]!,
		);
		const res = handleMouseEvent(
			initialMouseDragState(),
			{ kind: "mouse", action: "press", button: 0, row: 1, col: 6, sequence: "", x10: false },
			{
				width: 80,
				plainLines: [settledThink],
				scrollOffsetRows: 0,
				transcriptRows: { first: 1, last: 1 },
				overlayOpen: false,
				fullTracking: false,
				copyOnSelect: false,
			},
		);
		expect(res.effects.some((e) => e.type === "toggle-thinking")).toBe(true);
	});

	test("scrollbar and click-to-bottom banner render cleanly when history overflows and user scrolls up", () => {
		const theme = getTui3Theme("nocturne");
		const welcomeView = renderTui3View(
			baseViewState({ recentSessions: [], rows: [] }),
			{ width: 96, height: 22, theme: theme.legacyTheme },
		);
		expect(stripVTControlCharacters(welcomeView.slice(0, 12).join("\n"))).not.toContain("│");

		const manyRows = Array.from({ length: 24 }, (_, i) =>
			makeRow({ id: `r-${i}`, kind: i % 2 === 0 ? "user" : "assistant", content: `Line content ${i}` }),
		);
		const scrolled = renderTui3View(
			baseViewState({ rows: manyRows, transcriptScroll: 5 }),
			{ width: 96, height: 22, theme: theme.legacyTheme },
		);
		const plain = stripVTControlCharacters(scrolled.join("\n"));
		expect(plain).toContain("(click)");
		expect(plain).toContain("┃");
		expect(plain).toContain("│");
	});

	test("permission modes remain visible on narrow terminals and composer keeps vertical breathing room", () => {
		const theme = getTui3Theme("nocturne");
		const frame = renderTui3View(
			baseViewState({
				permissionMode: "plan",
				busy: true,
				busyElapsedMs: 1400,
				animationTimeMs: 1400,
				rows: [makeRow({ id: "a1", kind: "assistant", content: "Ready to plan." })],
			}),
			{ width: 64, height: 24, theme: theme.legacyTheme },
		).map((ln) => stripVTControlCharacters(ln));
		const joined = frame.join("\n");
		expect(joined).toContain("Plan Mode");
		expect(joined).toContain("/plan mode");

		const topBracketIdx = frame.findIndex((ln) => ln.includes("╭"));
		const botBracketIdx = frame.findIndex((ln) => ln.includes("╰"));
		const thinkingIdx = frame.findIndex((ln) => ln.includes("Thinking…"));
		expect(thinkingIdx).toBeGreaterThan(1);
		expect(frame[thinkingIdx - 1]?.trim()).toBe("");
		expect(topBracketIdx).toBeGreaterThan(thinkingIdx + 1);
		expect(frame[thinkingIdx + 1]?.trim()).toBe("");
		expect(frame[topBracketIdx - 1]?.trim()).toBe("");
		expect(botBracketIdx).toBeGreaterThan(topBracketIdx);
		expect(frame[botBracketIdx + 1]?.trim()).toBe("");
		expect(frame.slice(botBracketIdx + 1).some((ln) => ln.includes("Thinking…"))).toBe(false);

		for (const elapsed of [65_000, 125_000, 200_000]) {
			const longFrame = renderTui3View(
				baseViewState({
					busy: true,
					busyElapsedMs: elapsed,
					animationTimeMs: elapsed,
					rows: [makeRow({ id: "a1", kind: "assistant", content: "Working on task." })],
				}),
				{ width: 76, height: 20, theme: theme.legacyTheme },
			)
				.map((ln) => stripVTControlCharacters(ln))
				.join("\n");
			expect(longFrame).toContain("Thinking…");
			expect(longFrame).toContain("esc interrupt");
			expect(longFrame).not.toContain("taking a while");
			expect(longFrame).not.toContain("still working");
			expect(longFrame).not.toContain("longer than usual");
		}

		const settledSummaryFrame = renderTui3View(
			baseViewState({
				busy: false,
				turnSummary: { tone: "ok", label: "done", elapsedMs: 145_700, tokens: { input: 47_900, output: 410 } },
				rows: [makeRow({ id: "a1", kind: "assistant", content: "Cumartesi otomasyonu bunu kovalıyor." })],
			}),
			{ width: 88, height: 22, theme: theme.legacyTheme },
		).map((ln) => stripVTControlCharacters(ln));
		const replyIdx = settledSummaryFrame.findIndex((ln) => ln.includes("Cumartesi otomasyonu"));
		const nakataSummaryIdx = settledSummaryFrame.findIndex((ln) => ln.includes("● Nakata"));
		const summaryComposerIdx = settledSummaryFrame.findIndex((ln) => ln.includes("╭"));
		expect(replyIdx).toBeGreaterThan(0);
		expect(nakataSummaryIdx).toBeGreaterThan(replyIdx + 1);
		expect(settledSummaryFrame[nakataSummaryIdx - 1]?.trim()).toBe("");
		expect(summaryComposerIdx).toBeGreaterThan(nakataSummaryIdx + 1);
		expect(settledSummaryFrame[nakataSummaryIdx + 1]?.trim()).toBe("");

		const headingMd = stripVTControlCharacters(
			renderTui3Markdown("## Config `mode` check<br>Line two\n\nParagraph", 70, theme).join("\n"),
		);
		expect(headingMd).toContain("Config mode check");
		expect(headingMd).not.toContain("<br>");
	});

	test("renderTui3View renders live thinking, settled fold, and Ctrl+P expansion without splitting tool phases", () => {
		const theme = getTui3Theme("nocturne");
		const st = createTurnState({ maxRows: 100, maxLiveTextBytes: 8192 });
		st.apply({ type: "user", content: "explain the architecture" });
		st.apply({ type: "thinking", content: "First reasoning step\nSecond reasoning step" });

		const liveFrame = renderTui3View(
			baseViewState({
				rows: st.snapshot().rows,
				busy: true,
				busyElapsedMs: 800,
				animationTimeMs: 800,
			}),
			{ width: 88, height: 24, theme: theme.legacyTheme },
		).map((ln) => stripVTControlCharacters(ln));
		// Thinking starts auto-collapsed even while live until clicked or Ctrl+P.
		expect(liveFrame.join("\n")).toContain("Thinking…");
		expect(liveFrame.join("\n")).toContain("▸");
		expect(liveFrame.join("\n")).not.toContain("Second reasoning step");
		// Clicking the live Thinking header row triggers toggle-thinking.
		const liveThinkIdx = liveFrame.findIndex((ln) => ln.includes("Thinking…"));
		expect(liveThinkIdx).toBeGreaterThanOrEqual(0);
		const liveThinkDeps = {
			width: 88,
			plainLines: liveFrame,
			scrollOffsetRows: 0,
			overlayOpen: false,
			fullTracking: true,
			copyOnSelect: false,
		};
		const pressThink = handleMouseEvent(
			initialMouseDragState(),
			{ kind: "mouse", button: 0, action: "press", row: liveThinkIdx + 1, col: 10, sequence: "" },
			liveThinkDeps,
		).state;
		const releaseThink = handleMouseEvent(
			pressThink,
			{ kind: "mouse", button: 0, action: "release", row: liveThinkIdx + 1, col: 10, sequence: "" },
			liveThinkDeps,
		);
		expect(releaseThink.effects).toContainEqual({ type: "toggle-thinking" });

		st.apply({ type: "tool_start", id: "r1", name: "Read", preview: "src/a.ts" });
		st.apply({ type: "tool_finish", id: "r1", content: "ok", isError: false });
		st.apply({ type: "thinking", content: "Third reasoning step after read" });
		st.apply({ type: "tool_start", id: "g1", name: "Grep", preview: "router" });
		st.apply({ type: "tool_finish", id: "g1", content: "2 hits", isError: false });
		st.apply({ type: "text", content: "Here is the architecture summary." });
		st.apply({ type: "finish" });

		const collapsedFrame = renderTui3View(
			baseViewState({ rows: st.snapshot().rows }),
			{ width: 88, height: 26, theme: theme.legacyTheme },
		).map((ln) => stripVTControlCharacters(ln));
		const collapsedJoined = collapsedFrame.join("\n");
		// The settled label is chosen deterministically from the row id, so either
		// wording is valid here.
		expect(collapsedJoined).toMatch(/\+ (?:Thought|Inner Voice)/);
		expect(collapsedJoined).toContain("▸");
		expect(collapsedJoined).not.toContain("First reasoning step");
		expect(collapsedJoined).not.toContain("Third reasoning step after read");
		expect(collapsedJoined).toContain("Explored");

		// Ctrl+P (toggleCollapsed("thinking")) expands the merged reasoning block
		st.toggleCollapsed("thinking");
		const expandedFrame = renderTui3View(
			baseViewState({ rows: st.snapshot().rows }),
			{ width: 88, height: 28, theme: theme.legacyTheme },
		).map((ln) => stripVTControlCharacters(ln));
		const expandedJoined = expandedFrame.join("\n");
		expect(expandedJoined).toContain("▾");
		expect(expandedJoined).toContain("First reasoning step");
		expect(expandedJoined).toContain("Third reasoning step after read");

		// Pressing Ctrl+P again folds it back
		st.toggleCollapsed("thinking");
		const refoldedFrame = renderTui3View(
			baseViewState({ rows: st.snapshot().rows }),
			{ width: 88, height: 26, theme: theme.legacyTheme },
		).map((ln) => stripVTControlCharacters(ln));
		expect(refoldedFrame.join("\n")).toContain("▸");
		expect(refoldedFrame.join("\n")).not.toContain("First reasoning step");
	});

	test("svelka theme preserves high-contrast tool targets, inline code pills, and clean headerless live layout", () => {
		const svelka = getTui3Theme("svelka");
		const groupedBash = renderTui3ToolRow(
			makeRow({
				id: "grp-1",
				kind: "tool",
				name: "Bash",
				activityTitle: "Checked",
				collapsed: false,
				group: [
					{
						name: "Bash",
						preview: "echo hello",
						status: "complete",
					},
				],
			}),
			96,
			svelka,
			false,
		).join("\n");
		expect(groupedBash).toContain(fgSgr(svelka.textPrimary));
		expect(groupedBash).toContain(fgSgr(svelka.accentSecondary));

		const mdPill = renderTui3Markdown("Verified `pkl_sha: abc` cleanly.", 72, svelka).join("\n");
		expect(mdPill).toContain(bgSgr(svelka.inlineCodeBg));
		expect(mdPill).toContain(fgSgr(svelka.inlineCodeFg));

		const calmProse = renderTui3Markdown("Updated snake_case and src/file.ts with --flag-one calmly.", 72, svelka).join("\n");
		expect(calmProse).not.toContain(bgSgr(svelka.inlineCodeBg));

		const liveFrame = renderTui3View(
			baseViewState({
				themeName: "svelka",
				permissionMode: "default",
				rows: [makeRow({ id: "u1", kind: "user", content: "status check" })],
			}),
			{ width: 96, height: 22, theme: svelka.legacyTheme },
		).map((ln) => stripVTControlCharacters(ln));
		const joined = liveFrame.join("\n");
		expect(joined).toContain("Nakata · claude-opus-4-6");
		expect(joined).not.toContain("Build · claude-opus-4-6");
		expect(liveFrame[0]!.trim()).toBe("");
	});

	test("supports 50/50 split and unified inline diffs stably per card across themes", () => {
		clearTui3DiffCache();
		const diff = "@@ -10,3 +10,3 @@\n const a = 1;\n-const b = 2;\n+const b = 99;\n const c = 3;";

		expect(resolveRandomDiffMode("card-split", () => 0.12)).toBe("split");
		expect(resolveRandomDiffMode("card-split", () => 0.99)).toBe("split");
		expect(resolveRandomDiffMode("card-unified", () => 0.78)).toBe("unified");
		expect(resolveRandomDiffMode("card-unified", () => 0.01)).toBe("unified");

		for (const themeName of ["svelka", "nocturne"]) {
			const theme = getTui3Theme(themeName);
			const splitLines = renderTui3InlineDiff(diff, "src/math.ts", 100, theme, false, "split").map((l) =>
				stripVTControlCharacters(l),
			);
			const unifiedLines = renderTui3InlineDiff(diff, "src/math.ts", 100, theme, false, "unified").map((l) =>
				stripVTControlCharacters(l),
			);
			expect(splitLines.length).toBeLessThan(unifiedLines.length);
			expect(splitLines.join("\n")).toContain("│");
			expect(unifiedLines.join("\n")).not.toContain("│");
		}

		clearTui3DiffCache();
		expect(resolveRandomDiffMode("card-split", () => 0.9)).toBe("unified");

		// Explicit 50/50 split roll renders side-by-side table diff on medium/mobile widths too
		const svelka = getTui3Theme("svelka");
		const mobileSplit = renderTui3InlineDiff(diff, "src/math.ts", 42, svelka, false, "split").map((l) =>
			stripVTControlCharacters(l),
		);
		const mobileUnified = renderTui3InlineDiff(diff, "src/math.ts", 42, svelka, false, "unified").map((l) =>
			stripVTControlCharacters(l),
		);
		expect(mobileSplit.length).toBeLessThan(mobileUnified.length);
		expect(mobileSplit.join("\n")).toContain("│");
		expect(mobileUnified.join("\n")).not.toContain("│");

		// Insertion-only Edit diffs with context lines also render side-by-side in split mode.
		const insertOnlyDiff = buildContextToolDiff("Edit", {
			file_path: "src/math.ts",
			old_string: "const a = 1;\nconst b = 2;",
			new_string: "const a = 1;\nconst mid = 1.5;\nconst b = 2;",
		});
		const insertSplit = renderTui3InlineDiff(insertOnlyDiff, "src/math.ts", 64, svelka, false, "split").map((l) =>
			stripVTControlCharacters(l),
		);
		expect(insertSplit.some((l) => l.includes("│"))).toBe(true);

		// Default runtime RNG strictly alternates 50/50 across consecutive cards so every pair
		// of diff cards shows both styles (split table │ and unified single-column).
		clearTui3DiffCache();
		const m1 = resolveRandomDiffMode("auto-card-1");
		const m2 = resolveRandomDiffMode("auto-card-2");
		const m3 = resolveRandomDiffMode("auto-card-3");
		const m4 = resolveRandomDiffMode("auto-card-4");
		expect(m2).not.toBe(m1);
		expect(m3).toBe(m1);
		expect(m4).toBe(m2);
	});

	test("places earlier-lines banner above tailed Bash output, wraps commands, and renders Read/Write line numbers", () => {
		const theme = getTui3Theme("svelka");
		const output14 = Array.from({ length: 14 }, (_, i) => `line-${i + 1}`).join("\n");
		const bashLines = renderTui3ToolRow(
			makeRow({
				id: "bash-14",
				kind: "tool",
				name: "Bash",
				collapsed: true,
				preview: "cd /very/long/workspace/path && bun test src/tui3/tui3.test.ts --timeout 10000 --bail",
				content: output14,
			}),
			72,
			theme,
		).map((l) => stripVTControlCharacters(l));
		const bannerIdx = bashLines.findIndex((l) => l.includes("(6 earlier lines · click or Ctrl+O)"));
		const tailedStartIdx = bashLines.findIndex((l) => l.includes("line-7"));
		const tailedEndIdx = bashLines.findIndex((l) => l.includes("line-14"));
		expect(bannerIdx).toBeGreaterThan(-1);
		expect(tailedStartIdx).toBeGreaterThan(bannerIdx);
		expect(tailedEndIdx).toBeGreaterThan(tailedStartIdx);
		expect(bashLines.join("\n")).toContain("$ cd /very/long/workspace/path");

		const writePlain = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({
					id: "write-no-diff",
					kind: "tool",
					name: "Write",
					preview: "src/app.ts",
					content: "const a = 1;\nconst b = 2;\nreturn a + b;",
				}),
				80,
				theme,
			).join("\n"),
		);
		expect(writePlain).toContain("3 lines");
		expect(writePlain).toContain("1  const a = 1;");
		expect(writePlain).toContain("3  return a + b;");

		const readPlain = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({
					id: "read-1",
					kind: "tool",
					name: "Read",
					collapsed: false,
					preview: "src/app.ts",
					content: "export const x = 1;\nexport const y = 2;",
				}),
				80,
				theme,
			).join("\n"),
		);
		expect(readPlain).toContain("2 lines");
		expect(readPlain).toContain("1  export const x = 1;");
		expect(readPlain).toContain("2  export const y = 2;");
	});

	test("renders Braille spinner in busy composer and live rail, and shows live Bash command rail for cd commands", () => {
		const svelka = getTui3Theme("svelka");
		const busyComposer = renderTui3Composer({
			input: "",
			cursor: 0,
			width: 88,
			theme: svelka,
			busy: true,
			animationTimeMs: 160,
			modelName: "claude-opus-4-6",
		}).map((l) => stripVTControlCharacters(l));
		expect(busyComposer[1]).toContain("›");
		expect(busyComposer[1]).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
		expect(busyComposer[busyComposer.length - 1]).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
		expect((busyComposer.join("\n").match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g) ?? []).length).toBe(1);

		const idleComposer = renderTui3Composer({
			input: "",
			cursor: 0,
			width: 88,
			theme: svelka,
			busy: false,
			modelName: "claude-opus-4-6",
		}).map((l) => stripVTControlCharacters(l));
		expect(idleComposer[1]).toContain("›");
		expect(idleComposer.join("\n")).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);

		const liveRailView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				busy: true,
				busyElapsedMs: 500,
				animationTimeMs: 240,
				rows: [makeRow({ id: "u1", kind: "user", content: "run checks" })],
				toolOverlay: {
					visible: true,
					entries: [
						{
							id: "b1",
							name: "Bash",
							status: "live",
							preview: "cd /tmp/demo && bun test",
							output: "",
						},
					],
				},
			}),
			{ width: 96, height: 24, theme: svelka.legacyTheme },
		).map((l) => stripVTControlCharacters(l));
		const liveJoined = liveRailView.join("\n");
		expect((liveJoined.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g) ?? []).length).toBe(1);
		expect(liveJoined).toContain("ctrl+b for details");
	});

	test("composer shifts highlight background per permission mode and omits transient orange queued highlight", () => {
		const svelka = getTui3Theme("svelka");
		const expectedModeBg: Array<[string, string]> = [
			["acceptEdits", "rgb(70,26,30)"],
			["plan", "rgb(24,45,72)"],
			["autoMode", "rgb(24,58,35)"],
		];
		for (const [mode, rgb] of expectedModeBg) {
			const lines = renderTui3Composer({
				input: "",
				cursor: 0,
				width: 84,
				theme: svelka,
				permissionMode: mode,
				modelName: "claude-opus-4-6",
			});
			expect(lines.join("\n")).toContain(bgSgr(rgb));
			expect(lines.join("\n")).not.toContain(bgSgr(svelka.elevatedBg));
		}

		for (const calmMode of ["bypassPermissions", "dontAsk"]) {
			const calmLines = renderTui3Composer({
				input: "",
				cursor: 0,
				width: 84,
				theme: svelka,
				permissionMode: calmMode,
				modelName: "claude-opus-4-6",
			});
			expect(calmLines.join("\n")).toContain(bgSgr(svelka.elevatedBg));
			expect(calmLines.join("\n")).not.toContain(bgSgr("rgb(64,54,20)"));
		}

		const ultraLines = renderTui3Composer({
			input: "",
			cursor: 0,
			width: 84,
			theme: svelka,
			permissionMode: "default",
			isUltra: true,
			animationTimeMs: 2000,
		});
		expect(ultraLines.join("\n")).not.toContain(bgSgr(svelka.elevatedBg));

		const daylight = getTui3Theme("daylight");
		const lightPlan = renderTui3Composer({
			input: "",
			cursor: 0,
			width: 84,
			theme: daylight,
			permissionMode: "plan",
		});
		expect(lightPlan.join("\n")).not.toContain(bgSgr("rgb(24,45,72)"));
		expect(lightPlan.join("\n")).not.toContain(bgSgr(daylight.elevatedBg));

		const lightBypass = renderTui3Composer({
			input: "",
			cursor: 0,
			width: 84,
			theme: daylight,
			permissionMode: "bypassPermissions",
		});
		expect(lightBypass.join("\n")).toContain(bgSgr(daylight.elevatedBg));

		const frameWithQueue = renderTui3View(
			baseViewState({
				themeName: "svelka",
				permissionMode: "plan",
				busy: true,
				queued: ["deploy after review"],
				rows: [makeRow({ id: "u1", kind: "user", content: "start work" })],
			}),
			{ width: 88, height: 22, theme: svelka.legacyTheme },
		).join("\n");
		expect(frameWithQueue).toContain(bgSgr("rgb(24,45,72)"));
		expect(frameWithQueue).not.toContain(bgSgr("rgb(138,60,12)"));
		expect(stripVTControlCharacters(frameWithQueue)).not.toContain("↳ Next");
	});

	test("renders wire delegate system messages as structured markdown cards and aligns wrapped system/user paragraphs", () => {
		const svelka = getTui3Theme("svelka");
		const wireMsg = [
			"[wire agy-30605 (3f045f6e) · delegate] **P4** gorevine geciyorum: `src/tui3/` icinde calis.",
			"",
			"1) Yeni izole worktree ac ve testi kos.",
			"2) Sadece `src/tui3/` icinde kal.",
			'Text you write in this session does not reach the sender. To answer, use WireSend {"to":"3f045f6e","msgType":"reply","replyTo":"f490590e59124038a87b5a51872c61cf","message":"<your answer>"}. This message was delivered directly; do not read an inbox.',
		].join("\n");
		const wireLines = renderTui3Row(
			makeRow({ id: "sys-wire", kind: "system", content: wireMsg }),
			72,
			svelka,
		);
		for (const ln of wireLines) expect(visibleWidth(ln)).toBe(72);
		const wirePlain = stripVTControlCharacters(wireLines.join("\n"));
		expect(wirePlain).toContain("⚠ wire · agy-30605 (3f045f6e) · delegate");
		expect(wireLines.join("\n")).toContain("38;2;255;140;42m");
		expect(wirePlain).toContain("P4 gorevine geciyorum");
		expect(wirePlain).not.toContain("**P4**");
		expect(wirePlain).not.toContain("Text you write in this session");
		expect(wirePlain).not.toContain('"msgType":"reply"');
		expect(wirePlain).not.toContain("replyTo");
		// Every card line carries the left `▎` border at col 2 (no col-0 overflow).
		for (const ln of wireLines) {
			expect(stripVTControlCharacters(ln).startsWith("  ▎")).toBe(true);
		}

		// Empty body + Answer with ONE call JSON hint also hides model-only routing boilerplate.
		const oneCallMsg =
			'[wire peer-b · ask] \nAnswer with ONE call: WireSend {"to":"peer-b","msgType":"reply","replyTo":"abc123","message":"<your answer>"}\nNo other wire tool is needed for this message.';
		const oneCallPlain = stripVTControlCharacters(
			renderTui3Row(makeRow({ id: "sys-wire-empty", kind: "system", content: oneCallMsg }), 72, svelka).join("\n"),
		);
		expect(oneCallPlain).toContain("⚠ wire · peer-b · ask");
		expect(oneCallPlain).not.toContain("Answer with ONE call");
		expect(oneCallPlain).not.toContain('"replyTo"');

		const wrappedSys = renderTui3Row(
			makeRow({
				id: "sys-plain",
				kind: "system",
				content:
					"Long system notification line that wraps cleanly onto multiple rows without jumping back to column zero\n\nSecond paragraph after blank line",
			}),
			60,
			svelka,
		).map((l) => stripVTControlCharacters(l));
		expect(wrappedSys.some((l) => l.trim() === "")).toBe(true);
		for (const ln of wrappedSys.filter((l) => l.trim().length > 0)) {
			expect(ln.startsWith("     ")).toBe(true);
		}

		const userParagraphs = renderTui3Row(
			makeRow({
				id: "user-paras",
				kind: "user",
				content: "First paragraph\n\nSecond paragraph",
			}),
			72,
			svelka,
		).map((l) => stripVTControlCharacters(l));
		const firstIdx = userParagraphs.findIndex((l) => l.includes("First paragraph"));
		const secondIdx = userParagraphs.findIndex((l) => l.includes("Second paragraph"));
		expect(secondIdx - firstIdx).toBe(2);
	});

	test("composer uses plain Ask anything hint and tool cards never leak raw JSON previews", () => {
		const svelka = getTui3Theme("svelka");
		const composerPlain = stripVTControlCharacters(
			renderTui3Composer({
				input: "",
				cursor: 0,
				width: 88,
				theme: svelka,
			}).join("\n"),
		);
		expect(composerPlain).toContain("Ask anything");
		expect(composerPlain).not.toContain("Fix a TODO");

		expect(
			toolPreview("UpdateWorkState", {
				summary: 'Objective: belirsiz — kullanıcı "bugün bana ne" dedi',
			}),
		).toBe('Objective: belirsiz — kullanıcı "bugün bana ne" dedi');
		expect(toolPreview("UpdateWorkState", {})).toBe("");

		const truncatedJson =
			'{"summary":"Objective: belirsiz — kullanıcı \\"bugün bana ne\\" dedi, tam istek netleş';
		const grouped = renderTui3ToolRow(
			makeRow({
				id: "ws-group",
				kind: "tool",
				name: "@activity:run",
				collapsed: false,
				activityTitle: `Ran ${truncatedJson}`,
				group: [{ name: "UpdateWorkState", preview: truncatedJson, status: "complete" }],
			}),
			100,
			svelka,
		);
		const groupedPlain = stripVTControlCharacters(grouped.join("\n"));
		expect(groupedPlain).toContain("Ran Objective: belirsiz");
		expect(groupedPlain).toContain("UpdateWorkState Objective: belirsiz");
		expect(groupedPlain).not.toContain('{"summary"');
		expect(groupedPlain).not.toContain('\\"');
	});

	test("clickable wire footer and badge toggle active Wire session panel with click-to-message", () => {
		const svelka = getTui3Theme("svelka");
		const agents = [
			{ id: "28551dd9", hostname: "nakata-host-4851", client: "nakata", status: "online", live: "idle" },
			{ id: "aa06a46e", hostname: "nakata-host-90269", client: "nakata", status: "online", live: "thinking" },
			{ id: "4a08571e", hostname: "agy-378028a2-5172", client: "agy", status: "online", live: "idle" },
			{ id: "872cec36", hostname: "hermes", client: "nakata", status: "online", live: "tool:Bash" },
		];
		const click = (
			plainLines: string[],
			row: number,
			col: number,
			width: number,
			opts?: { wireHitMap?: WireHitMap | null; overlayOpen?: boolean },
		) => {
			const deps = {
				width,
				plainLines,
				scrollOffsetRows: 0,
				overlayOpen: opts?.overlayOpen ?? false,
				fullTracking: true,
				copyOnSelect: false,
				wireHitMap: opts?.wireHitMap ?? null,
			};
			const st = handleMouseEvent(
				initialMouseDragState(),
				{ kind: "mouse", button: 0, action: "press", row, col, sequence: "" },
				deps,
			).state;
			return handleMouseEvent(
				st,
				{ kind: "mouse", button: 0, action: "release", row, col, sequence: "" },
				deps,
			).effects;
		};

		// 1) Closed state: footer `● wire · 4 ▾` pill and top presence chip are clickable toggles.
		const closedLines = renderTui3View(
			baseViewState({
				themeName: "svelka",
				permissionMode: "bypassPermissions",
				wireStatus: { on: true, queued: 0, error: false },
				wireAgents: agents,
				wireDockOpen: false,
				rows: [makeRow({ id: "u1", kind: "user", content: "hi" })],
			}),
			{ width: 116, height: 22, theme: svelka.legacyTheme },
		);
		const closedPlain = closedLines.map((l) => stripVTControlCharacters(l));
		const footerRowIdx = closedPlain.length - 1;
		const footerLine = closedPlain[footerRowIdx]!;
		expect(footerLine).toContain("● wire · 4 ▾");
		expect(closedLines[footerRowIdx]!).toContain(bgSgr(svelka.elevatedBg));
		const hoveredClosedLines = renderTui3View(
			baseViewState({
				themeName: "svelka",
				permissionMode: "bypassPermissions",
				wireStatus: { on: true, queued: 0, error: false },
				wireAgents: agents,
				wireDockOpen: false,
				hoveredWireTrigger: true,
				rows: [makeRow({ id: "u1", kind: "user", content: "hi" })],
			}),
			{ width: 116, height: 22, theme: svelka.legacyTheme },
		);
		expect(hoveredClosedLines[footerRowIdx]!).toContain(bgSgr(svelka.hoverBg));
		const wireCol = footerLine.indexOf("● wire") + 3;
		expect(click(closedPlain, footerRowIdx + 1, wireCol, 116)).toContainEqual({
			type: "toggle-wire-panel",
		});
		// Clicking mode label on the left of the footer does NOT toggle wire.
		expect(click(closedPlain, footerRowIdx + 1, 5, 116)).not.toContainEqual({
			type: "toggle-wire-panel",
		});
		const badgeRowIdx = closedPlain.findIndex((l) => l.includes("peers · 4 online"));
		expect(badgeRowIdx).toBeGreaterThanOrEqual(0);
		expect(click(closedPlain, badgeRowIdx + 1, 8, 116)).toContainEqual({
			type: "toggle-wire-panel",
		});

		// 2) Open state on a short 1-message conversation: full session list renders and is clickable.
		let dockHitMap: WireHitMap | null = null;
		const openLines = renderTui3View(
			baseViewState({
				themeName: "svelka",
				wireStatus: { on: true, queued: 0, error: false },
				wireAgents: agents,
				wireDockOpen: true,
				hoveredWirePeerId: "aa06a46e",
				input: "/wire send agy-378028a2-5172 ",
				cursor: 29,
				rows: [makeRow({ id: "u1", kind: "user", content: "hi" })],
			}),
			{
				width: 116,
				height: 22,
				theme: svelka.legacyTheme,
				onWireHitMap: (map) => {
					dockHitMap = map;
				},
			},
		);
		const openPlain = openLines.map((l) => stripVTControlCharacters(l));
		const joinedOpen = openPlain.join("\n");
		expect(joinedOpen).toContain("WIRE SESSIONS");
		expect(joinedOpen).toContain("nakata-host-4851");
		expect(joinedOpen).toContain("nakata-host-90269");
		expect(joinedOpen).toContain("agy-378028a2-5172");
		expect(joinedOpen).toContain("hermes");
		expect(openLines.join("\n")).toContain(bgSgr(svelka.hoverBg));
		expect(dockHitMap).not.toBeNull();
		const map = dockHitMap!;
		expect(map.kind).toBe("dock");
		expect(map.rows).toHaveLength(4);
		const targetRow = map.rows.find((r) => r.target === "nakata-host-90269")!;
		expect(targetRow).toBeDefined();
		expect(click(openPlain, targetRow.row, map.leftCol + 4, 116, { wireHitMap: map })).toContainEqual({
			type: "wire-pick-peer",
			id: "aa06a46e",
			hostname: "nakata-host-90269",
			target: "nakata-host-90269",
			fromOverlay: false,
		});
		// Clicking transcript to the left of the dock does NOT trigger wire-pick-peer.
		expect(
			click(openPlain, targetRow.row, Math.max(1, map.leftCol - 5), 116, { wireHitMap: map }).some(
				(e) => e.type === "wire-pick-peer",
			),
		).toBe(false);
		// Clicking dock header row closes the panel.
		expect(click(openPlain, map.closeRow, map.rightCol - 1, 116, { wireHitMap: map })).toContainEqual({
			type: "close-wire-panel",
		});

		// 3) Narrow terminal wirePicker overlay also supports click-to-message despite overlayOpen.
		let pickerHitMap: WireHitMap | null = null;
		const pickerLines = renderTui3View(
			baseViewState({
				themeName: "svelka",
				wireStatus: { on: true, queued: 0, error: false },
				wireAgents: agents,
				wirePicker: {
					peers: agents.map(({ id, hostname, client, live }) => ({ id, hostname, client, live })),
					selected: 0,
				},
			}),
			{
				width: 72,
				height: 20,
				theme: svelka.legacyTheme,
				onWireHitMap: (m) => {
					pickerHitMap = m;
				},
			},
		);
		const pickerPlain = pickerLines.map((l) => stripVTControlCharacters(l));
		expect(pickerHitMap).not.toBeNull();
		const pMap = pickerHitMap!;
		expect(pMap.kind).toBe("picker");
		const pickedOverlayRow = pMap.rows.find((r) => r.target === "hermes")!;
		expect(pickedOverlayRow).toBeDefined();
		expect(
			click(pickerPlain, pickedOverlayRow.row, pMap.leftCol + 6, 72, {
				wireHitMap: pMap,
				overlayOpen: true,
			}),
		).toContainEqual({
			type: "wire-pick-peer",
			id: "872cec36",
			hostname: "hermes",
			target: "hermes",
			fromOverlay: true,
		});

		// 4) Draft composition helper preserves typed text and swaps target cleanly.
		expect(composeWireSendInput("", "nakata-host-90269")).toEqual({
			text: "/wire send nakata-host-90269 ",
			cursor: 29,
		});
		expect(composeWireSendInput("selam durum nedir", "agy-378028a2-5172")).toEqual({
			text: "/wire send agy-378028a2-5172 selam durum nedir",
			cursor: 46,
		});
		expect(
			composeWireSendInput("/wire send nakata-host-4851 kontrol et", "hermes"),
		).toEqual({
			text: "/wire send hermes kontrol et",
			cursor: 28,
		});
	});

	test("hovered Explored activity row glows bright white, translucent session tabs switch on click, and WireSend JSON previews stay human-readable", () => {
		const svelka = getTui3Theme("svelka");
		// 1) White bright foreground glow on hovered inline activity row.
		const activityRows = [
			makeRow({ id: "u1", kind: "user", content: "find artemix" }),
			makeRow({
				id: "r1",
				kind: "tool",
				name: "Read",
				preview: "src/artemix.ts",
				content: "export const ok = true;",
				collapsed: true,
			}),
			makeRow({
				id: "g1",
				kind: "tool",
				name: "Grep",
				preview: "artemix",
				content: "src/artemix.ts:1",
				collapsed: true,
			}),
		];
		const baseLines = renderTui3View(
			baseViewState({ themeName: "svelka", rows: activityRows }),
			{ width: 96, height: 18, theme: svelka.legacyTheme },
		);
		const exploredIdx = baseLines.findIndex((l) => stripVTControlCharacters(l).includes("Explored"));
		expect(exploredIdx).toBeGreaterThanOrEqual(0);
		const hoveredLines = renderTui3View(
			baseViewState({
				themeName: "svelka",
				rows: activityRows,
				hoveredOutputRow: exploredIdx + 1,
			}),
			{ width: 96, height: 18, theme: svelka.legacyTheme },
		);
		expect(hoveredLines[exploredIdx]!).toContain(fgSgr("rgb(255,255,255)"));
		expect(hoveredLines[exploredIdx]!).toContain(bgSgr(svelka.hoverBg));
		expect(baseLines[exploredIdx]!).not.toContain(fgSgr("rgb(255,255,255)"));

		// User message and assistant prose rows also glow crisp white on hover,
		// while fenced code blocks inside an assistant reply keep their syntax colors.
		const msgRows = [
			makeRow({ id: "u-hover", kind: "user", content: "mesaj parlamasi testi" }),
			makeRow({
				id: "a-hover",
				kind: "assistant",
				content: "Duz aciklama satiri.\n\n```ts\nconst answer = 42;\n```",
			}),
		];
		const msgBase = renderTui3View(
			baseViewState({ themeName: "svelka", rows: msgRows }),
			{ width: 96, height: 28, theme: svelka.legacyTheme },
		);
		const userIdx = msgBase.findIndex((l) => stripVTControlCharacters(l).includes("mesaj parlamasi testi"));
		const proseIdx = msgBase.findIndex((l) => stripVTControlCharacters(l).includes("Duz aciklama satiri."));
		const codeIdx = msgBase.findIndex((l) => stripVTControlCharacters(l).includes("const answer = 42;"));
		expect(userIdx).toBeGreaterThanOrEqual(0);
		expect(proseIdx).toBeGreaterThanOrEqual(0);
		expect(codeIdx).toBeGreaterThanOrEqual(0);
		const userHovered = renderTui3View(
			baseViewState({ themeName: "svelka", rows: msgRows, hoveredOutputRow: userIdx + 1 }),
			{ width: 96, height: 28, theme: svelka.legacyTheme },
		);
		expect(userHovered[userIdx]!).toContain(fgSgr("rgb(255,255,255)"));
		expect(userHovered[userIdx]!).toContain(bgSgr(svelka.hoverBg));
		const assistantHovered = renderTui3View(
			baseViewState({ themeName: "svelka", rows: msgRows, hoveredOutputRow: proseIdx + 1 }),
			{ width: 96, height: 28, theme: svelka.legacyTheme },
		);
		expect(assistantHovered[proseIdx]!).toContain(fgSgr("rgb(255,255,255)"));
		expect(assistantHovered[proseIdx]!).toContain(bgSgr(svelka.hoverBg));
		expect(assistantHovered[codeIdx]!).not.toContain(fgSgr("rgb(255,255,255)"));

		// 2) Subtle translucent top session tabs + click to switch / close / new session.
		let tabMap: SessionTabsHitMap | null = null;
		const tabLines = renderTui3View(
			baseViewState({
				themeName: "svelka",
				rows: activityRows,
				sessionTabs: [
					{ id: "ses-active", title: "Nakata Evren flash", active: true },
					{ id: "ses-2", title: "Artex nedir", active: false },
					{ id: "ses-3", title: "Greeting", active: false },
				],
				hoveredSessionTabId: "ses-2",
			}),
			{
				width: 100,
				height: 18,
				theme: svelka.legacyTheme,
				onSessionTabsHitMap: (m) => {
					tabMap = m;
				},
			},
		);
		const tabRowPlain = stripVTControlCharacters(tabLines[0]!);
		expect(tabRowPlain).toContain("Nakata Evren flash");
		expect(tabRowPlain).toContain("Artex nedir");
		expect(tabRowPlain).toContain("Greeting");
		expect(tabRowPlain).toContain("×");
		expect(tabRowPlain).toContain("+");
		expect(tabLines[0]!).toContain(bgSgr(svelka.hoverBg));
		expect(tabMap).not.toBeNull();
		const hits = tabMap!;
		expect(hits.row).toBe(1);
		const pastTab = hits.items.find((t) => t.id === "ses-2")!;
		const closeActive = hits.items.find((t) => t.id === "ses-active" && t.action === "close")!;
		const newTab = hits.items.find((t) => t.id === "__new__")!;
		expect(pastTab).toBeDefined();
		expect(closeActive).toBeDefined();
		expect(newTab).toBeDefined();

		const plainTabs = tabLines.map((l) => stripVTControlCharacters(l));
		const clickTab = (col: number) => {
			const d = {
				width: 100,
				plainLines: plainTabs,
				scrollOffsetRows: 0,
				overlayOpen: false,
				fullTracking: true,
				copyOnSelect: false,
				sessionTabsHitMap: hits,
			};
			const st = handleMouseEvent(
				initialMouseDragState(),
				{ kind: "mouse", button: 0, action: "press", row: 1, col, sequence: "" },
				d,
			).state;
			return handleMouseEvent(
				st,
				{ kind: "mouse", button: 0, action: "release", row: 1, col, sequence: "" },
				d,
			).effects;
		};
		expect(clickTab(pastTab.startCol + 2)).toContainEqual({ type: "switch-session", id: "ses-2" });
		expect(clickTab(closeActive.startCol)).toContainEqual({ type: "close-session-tab", id: "ses-active" });
		expect(clickTab(newTab.startCol + 1)).toContainEqual({ type: "new-session" });

		// Switching tabs preserves stable slot order and updates titles in place.
		const initialTabs = [
			{ id: "ses-active", title: "New session", active: true },
			{ id: "ses-2", title: "Artex nedir", active: false },
			{ id: "ses-3", title: "Greeting", active: false },
		];
		const switchedTabs = syncSessionTabs(initialTabs, "/tmp/nonexistent-nakata-tabs", "ses-2");
		expect(switchedTabs.map((t) => t.id)).toEqual(["ses-active", "ses-2", "ses-3"]);
		expect(switchedTabs.map((t) => t.active)).toEqual([false, true, false]);
		const titledTabs = syncSessionTabs(initialTabs, "/tmp/nonexistent-nakata-tabs", "ses-active", {
			activeTitleFallback: "Fix hover highlight in TUI3",
		});
		expect(titledTabs[0]?.title).toBe("Fix hover highlight in TUI3");
		const afterClose = removeSessionTab(switchedTabs, "ses-2");
		expect(afterClose.tabs.map((t) => t.id)).toEqual(["ses-active", "ses-3"]);
		expect(afterClose.nextActiveId).toBe("ses-3");

		// When sessionTabs is omitted (closed by default at boot), no top tab strip is rendered.
		let closedTabMap: SessionTabsHitMap | null = hits;
		const noTabLines = renderTui3View(
			baseViewState({ themeName: "svelka", rows: activityRows }),
			{
				width: 100,
				height: 18,
				theme: svelka.legacyTheme,
				onSessionTabsHitMap: (m) => {
					closedTabMap = m;
				},
			},
		);
		expect(closedTabMap).toBeNull();
		expect(stripVTControlCharacters(noTabLines[0]!)).not.toContain("Nakata Evren flash");

		// 3) WireSend old persisted truncated JSON never shows raw JSON or useless "from:" prefix.
		const wireTrunc =
			'{"from":"4e23c5b2","message":"Hayir, artex-global/Artemix offense suite uzerinde cal';
		const wireGroup = renderTui3ToolRow(
			makeRow({
				id: "ws-wire",
				kind: "tool",
				name: "@activity:run",
				collapsed: false,
				activityTitle: `Ran ${wireTrunc}`,
				group: [{ name: "WireSend", preview: wireTrunc, status: "complete" }],
			}),
			100,
			svelka,
		);
		const wirePlain = stripVTControlCharacters(wireGroup.join("\n"));
		expect(wirePlain).toContain("Hayir, artex-global/Artemix");
		expect(wirePlain).not.toContain('{"from"');
		expect(wirePlain).not.toContain("from: 4e23c5b2");
		expect(
			toolPreview("WireSend", {
				from: "4e23c5b2",
				to: "peer-1",
				message: "Durum tamamlandi",
			}),
		).toBe("peer-1 · Durum tamamlandi");
	});

	test("all TUI3 themes (including zen) have distinct surfaces, valid RGB tokens, and high contrast without collisions", () => {
		const lum = (c: string): number => {
			const rgb = parseRgb(c);
			if (!rgb) return -1;
			const ch = (v: number) => {
				const s = v / 255;
				return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			};
			return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
		};
		const cr = (a: string, b: string): number => {
			const l1 = lum(a);
			const l2 = lum(b);
			return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
		};

		for (const name of tui3ThemeNames()) {
			const t = getTui3Theme(name);
			for (const [k, v] of Object.entries(t)) {
				if (typeof v === "string" && !["name", "label", "mode"].includes(k)) {
					expect(parseRgb(v), `${name}.${k}=${v}`).not.toBeNull();
				}
			}
			for (const [k, v] of Object.entries(t.syntax)) {
				expect(parseRgb(v), `${name}.syntax.${k}=${v}`).not.toBeNull();
			}
			expect(t.canvasBg, `${name}: canvasBg !== elevatedBg`).not.toBe(t.elevatedBg);
			expect(t.canvasBg, `${name}: canvasBg !== panelBg`).not.toBe(t.panelBg);
			expect(t.hoverBg, `${name}: hoverBg !== elevatedBg`).not.toBe(t.elevatedBg);
			expect(cr(t.textPrimary, t.canvasBg), `${name}: textPrimary/canvas`).toBeGreaterThanOrEqual(5.5);
			expect(cr(t.textPrimary, t.elevatedBg), `${name}: textPrimary/elevated`).toBeGreaterThanOrEqual(5.0);
			expect(cr(t.textPrimary, t.hoverBg), `${name}: textPrimary/hover`).toBeGreaterThanOrEqual(4.5);
			expect(cr(t.accentPrimary, t.canvasBg), `${name}: accentPrimary/canvas`).toBeGreaterThanOrEqual(3.2);
			expect(cr(t.accentPrimary, t.elevatedBg), `${name}: accentPrimary/elevated`).toBeGreaterThanOrEqual(3.0);
			expect(cr(t.inlineCodeFg, t.inlineCodeBg), `${name}: inlineCode contrast`).toBeGreaterThanOrEqual(3.5);
		}

		// Zen specifically has a warm sand accent (not pure white) and distinct composer surface.
		const zen = getTui3Theme("zen");
		expect(zen.canvasBg).not.toBe(zen.elevatedBg);
		expect(zen.accentPrimary).not.toBe("rgb(244,244,245)");
		const zenComposer = renderTui3Composer({
			input: "test",
			cursor: 4,
			width: 84,
			theme: zen,
			permissionMode: "default",
		});
		expect(zenComposer.join("\n")).toContain(bgSgr(zen.elevatedBg));
		expect(zenComposer.join("\n")).not.toContain(bgSgr(zen.canvasBg) + bgSgr(zen.elevatedBg));
	});

	test("upgraded usage panel displays context meter, cache hit percentage, 7-day trend, and top models", () => {
		const theme = getTui3Theme("zen");
		const lines = renderInsightsPanel(
			{
				tab: "usage",
				range: "all",
				statsView: "overview",
				focus: "tabs",
				copyNote: "",
				version: "0.1.34",
				cwd: "/repo",
				sessionId: "ses-1",
				model: "claude-opus-4-6",
				provider: "anthropic",
				permissionMode: "bypassPermissions",
				toolCount: 42,
				commandCount: 28,
				mcpConnected: 1,
				mcpDeferred: 0,
				mcpConnectedNames: ["wire"],
				mcpDeferredNames: [],
				diagnostics: [],
				usage: {
					input: 24_000,
					output: 6_000,
					cacheHit: 18_000,
					cacheMiss: 6_000,
					turns: 10,
					context: 48_000,
					costUsd: 0.245,
					apiDurationMs: 120_000,
					codeChanges: { files: 4, added: 85, removed: 12 },
				},
				activity: {
					lifetime: 400_000,
					peak: 100_000,
					streak: 5,
					bestStreak: 9,
					longestTaskMs: 600_000,
					models: new Map([
						["claude-opus-4-6", { turns: 15, tokens: 250_000 }],
						["deepseek-v4", { turns: 6, tokens: 80_000 }],
					]),
					daily: new Map([[new Date().toISOString().slice(0, 10), 45_000]]),
					dailyCost: new Map([[new Date().toISOString().slice(0, 10), 0.75]]),
				},
				durationMs: 300_000,
				durationTruncated: false,
				projectSessions: 12,
				recentCost: { today: 0.75, week: 4.2, month: 18.9 },
				planUsage: { state: "none" },
			},
			96,
			theme.legacyTheme,
		);
		const plain = stripVTControlCharacters(lines.join("\n"));
		expect(plain).toContain("[ ● Usage ]");
		expect(plain).toContain("44% of 110K auto-compact threshold");
		expect(plain).toContain("75% hit");
		expect(plain).toContain("7-day token trend");
		expect(plain).toContain("Top models (all sessions)");
		expect(plain).toContain("claude-opus-4-6");
		expect(plain).toContain("5d streak");
	});

	test("native TUI3 permission, question, and live command overlays match theme surfaces without legacy slabs", () => {
		const svelka = getTui3Theme("svelka");
		const daylight = getTui3Theme("daylight");

		// 1) Permission panel: structured Bash command preview + Always allow highlight + zero legacy yellow bars
		for (const theme of [svelka, daylight]) {
			const lines = renderTui3Permission(
				{
					toolName: "Bash",
					detail: JSON.stringify({
						command: "git status --short && bun test",
						description: "Inspect repository state",
					}),
					resolve: () => {},
				},
				96,
				theme,
				1, // Always allow selected
			);
			const joined = lines.join("\n");
			const plain = lines.map((l) => stripVTControlCharacters(l));
			expect(joined).toContain(bgSgr(theme.canvasBg));
			expect(joined).toContain(bgSgr(theme.panelBg));
			expect(joined).toContain(bgSgr(theme.codeBg));
			expect(joined).toContain(bgSgr(theme.hoverBg));
			expect(joined).toContain(fgSgr(theme.accentPrimary));
			expect(plain.join("\n")).toContain("Permission · Bash");
			expect(plain.join("\n")).toContain("Inspect repository state");
			expect(plain.join("\n")).toContain("$ git status --short && bun test");
			expect(plain.join("\n")).not.toContain('{"command"');
			expect(plain.join("\n")).toContain("[1] Allow once");
			expect(plain.join("\n")).toContain("❯ [2] Always allow");
			expect(plain.join("\n")).toContain("[3] Deny");
			// No legacy top/bottom full-width yellow rules
			expect(plain[0]!.trim()).toBe("▎");
			expect(plain.at(-1)!.trim()).toBe("▎");
		}

		// 2) Permission safety invariant: destructive tail stays visible when payload exceeds height budget
		const longDetail = Array.from({ length: 30 }, (_, i) =>
			i === 29 ? "rm -rf /dangerous-tail" : `echo safe-${i + 1}`,
		).join("\n");
		const boundedPerm = renderTui3Permission(
			{ toolName: "Bash", detail: longDetail, resolve: () => {} },
			88,
			svelka,
			0,
			14,
		);
		const boundedPlain = boundedPerm.map((l) => stripVTControlCharacters(l)).join("\n");
		expect(boundedPerm.length).toBeLessThanOrEqual(14);
		expect(boundedPlain).toContain("echo safe-1");
		expect(boundedPlain).toContain("rm -rf /dangerous-tail");
		expect(boundedPlain).toContain("lines omitted");
		expect(boundedPlain).toContain("Allow once");
		expect(boundedPlain).toContain("Always allow");
		expect(boundedPlain).toContain("Deny");
		expect(boundedPerm.join("\n")).not.toContain("38;2;136;136;136"); // no hardcoded #888888

		// 3) Edit permission renders diff preview cleanly with theme diff tokens
		const editPerm = renderTui3Permission(
			{
				toolName: "Edit",
				detail: JSON.stringify({
					file_path: "src/app.ts",
					old_string: "const a = 1;",
					new_string: "const a = 2;",
				}),
				resolve: () => {},
			},
			90,
			svelka,
			0,
		);
		expect(editPerm.join("\n")).toContain(bgSgr(svelka.diffDelLineBg));
		expect(editPerm.join("\n")).toContain(bgSgr(svelka.diffAddLineBg));
		expect(stripVTControlCharacters(editPerm.join("\n"))).toContain("src/app.ts");

		// 4) Question panel (including Always allow ComputerUse prompt + review contrast)
		const qLines = renderTui3Question(
			{
				prompt: {
					header: "ComputerUse",
					question: "Allow desktop click on `Terminal`?",
					options: [
						{ label: "Allow once", description: "Run this call only." },
						{ label: "Always allow", description: "Saves rule to user settings." },
						{ label: "Deny", description: "Block this call." },
					],
					multiSelect: false,
					allowFreeText: false,
					resolve: () => {},
				},
				index: 1,
				selected: [],
				freeText: "",
				reviewAnswer: null,
			},
			92,
			svelka,
			16,
		);
		const qJoined = qLines.join("\n");
		const qPlain = qLines.map((l) => stripVTControlCharacters(l)).join("\n");
		expect(qJoined).toContain(bgSgr(svelka.hoverBg));
		expect(qPlain).toContain("ComputerUse");
		expect(qPlain).toContain("❯ 2. Always allow");
		expect(qPlain).toContain("Saves rule to user settings.");

		const qReview = renderTui3Question(
			{
				prompt: {
					header: "Confirm",
					question: "Proceed?",
					options: [{ label: "Always allow" }],
					multiSelect: false,
					resolve: () => {},
				},
				index: 0,
				selected: [],
				freeText: "",
				reviewAnswer: ["Always allow"],
			},
			92,
			svelka,
			16,
		);
		expect(qReview.join("\n")).toContain(bgSgr(svelka.accentSuccess));
		expect(qReview.join("\n")).toContain(fgSgr(svelka.canvasBg));

		// 5) Live command / tool overlay panels use theme surfaces — zero legacy hardcoded rgb(68,68,76) slabs
		const liveOverlay = {
			visible: true,
			entries: [
				{
					id: "bash-1",
					name: "Bash",
					preview: "cd /tmp/demo && ls -la",
					output: "total 12\ndrwxr-xr-x 2 user staff 64 demo\nwarning: sample",
					status: "live" as const,
					startedAt: 1000,
				},
			],
		};
		for (const theme of [svelka, daylight]) {
			const shellRail = renderTui3ShellCommandRail(liveOverlay, 96, theme, 4500);
			const actBar = renderTui3ActivityBar(liveOverlay, 96, theme);
			const toolPanel = renderTui3ToolOverlay(liveOverlay, 96, theme, 10, 4500);
			expect(shellRail.length).toBeGreaterThan(0);
			for (const block of [actBar, toolPanel]) {
				const raw = block.join("\n");
				expect(block.length).toBeGreaterThan(0);
				expect(raw).toContain(bgSgr(theme.canvasBg));
				expect(raw).toContain(bgSgr(theme.panelBg));
				expect(raw).not.toContain("48;2;68;68;76");
				expect(raw).not.toContain("48;2;62;78;68");
				expect(raw).not.toContain("48;2;86;66;66");
			}
			expect(toolPanel.join("\n")).toContain(bgSgr(theme.codeBg));
		}

		// 6) Full renderTui3View integration with permission overlay + live tool overlay
		const permView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				permission: {
					toolName: "Bash",
					detail: JSON.stringify({ command: "bun test" }),
					resolve: () => {},
				},
				permissionIndex: 1,
			}),
			{ width: 100, height: 24, theme: svelka.legacyTheme },
		);
		expect(permView).toHaveLength(24);
		expect(stripVTControlCharacters(permView.join("\n"))).toContain("❯ [2] Always allow");
		expect(permView.join("\n")).toContain(bgSgr(svelka.hoverBg));

		const toolView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				busy: true,
				animationTimeMs: 4500,
				toolOverlay: liveOverlay,
			}),
			{ width: 100, height: 24, theme: svelka.legacyTheme },
		);
		expect(toolView).toHaveLength(24);
		expect(toolView.join("\n")).not.toContain("48;2;68;68;76");
		expect(toolView.join("\n")).toContain(bgSgr(svelka.panelBg));

		// 7) Live Compact card displays elapsed clock and errored Compact displays error styling
		const liveCompact = renderTui3ToolRow(
			makeRow({
				id: "cmp-live",
				kind: "tool",
				name: "Compact",
				status: "live",
				createdAt: 1_000,
			}),
			84,
			svelka,
			false,
			5_200,
		);
		const liveCompactPlain = stripVTControlCharacters(liveCompact.join("\n"));
		expect(liveCompactPlain).toContain("● Compacting context…");
		expect(liveCompactPlain).toContain("4.2s");

		const errCompact = renderTui3ToolRow(
			makeRow({
				id: "cmp-err",
				kind: "tool",
				name: "Compact",
				status: "error",
				content: "Compaction failed; continuing with existing context.",
			}),
			84,
			svelka,
		);
		expect(stripVTControlCharacters(errCompact.join("\n"))).toContain("✗ Compaction failed");
		expect(errCompact.join("\n")).toContain(fgSgr(svelka.accentError));

		// 8) Concurrent-session conflict overlay matches TUI3 permission card hierarchy on desktop & narrow mobile widths
		const conflictSample = {
			id: "71fce90d-1234-4567-89ab-cdef01234567",
			cwd: "/Users/dev",
			seq: 2458,
			label: "Selam",
			holderPid: 53934,
			holderTty: "ttys004",
			holderStartedAt: Date.now() - 2 * 3_600_000,
			selected: 0 as const,
		};
		for (const theme of [svelka, daylight]) {
			const conflictLines = renderTui3SessionConflict(conflictSample, 74, theme);
			const joined = conflictLines.join("\n");
			const plain = conflictLines.map((l) => stripVTControlCharacters(l));
			const plainJoined = plain.join("\n");
			expect(joined).toContain(bgSgr(theme.canvasBg));
			expect(joined).toContain(bgSgr(theme.panelBg));
			expect(joined).toContain(bgSgr(theme.codeBg));
			expect(joined).toContain(bgSgr(theme.hoverBg));
			expect(joined).toContain(fgSgr(theme.accentSuccess));
			expect(plainJoined).toContain("Session already open · #2458 · 71fce90d");
			expect(plainJoined).toContain("Selam");
			expect(plainJoined).toContain("PID 53934 (ttys004)");
			expect(plainJoined).toContain("❯ [1] Fork & continue");
			expect(plainJoined).toContain("[2] Attach anyway");
			expect(plainJoined).toContain("[3] Cancel");
			expect(plainJoined).toContain("1-3 / f·a·n quick");
			expect(plain[0]!.trim()).toBe("▎");
			expect(plain.at(-1)!.trim()).toBe("▎");
		}

		// Selected index 1 highlights Attach anyway with warning accent and fits tight height budget
		const attachConflict = renderTui3SessionConflict({ ...conflictSample, selected: 1 }, 88, svelka, 10);
		expect(attachConflict.length).toBeLessThanOrEqual(10);
		expect(attachConflict.join("\n")).toContain(bgSgr(svelka.hoverBg));
		expect(stripVTControlCharacters(attachConflict.join("\n"))).toContain("❯ [2] Attach anyway");

		// Full renderTui3View routes state.sessionConflict through the native TUI3 card (not legacy TUI2)
		const conflictView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				sessionConflict: conflictSample,
			}),
			{ width: 74, height: 24, theme: svelka.legacyTheme },
		);
		expect(conflictView).toHaveLength(24);
		expect(conflictView.join("\n")).toContain(bgSgr(svelka.hoverBg));
		expect(conflictView.join("\n")).toContain(bgSgr(svelka.codeBg));
		expect(stripVTControlCharacters(conflictView.join("\n"))).toContain("Session already open · #2458 · 71fce90d");
		expect(stripVTControlCharacters(conflictView.join("\n"))).toContain("❯ [1] Fork & continue");
	});

	test("native TUI3 session picker & session panel show clear close times, content-first preview, and green live indicator without ambiguous [open]", () => {
		const svelka = getTui3Theme("svelka");
		const pickerView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				sessionPicker: {
					selected: 0,
					tab: "local",
					sessions: [
						{
							id: "a1b2c3d4-0000",
							seq: 42,
							title: "MCP progress streaming",
							label: "add live loading weights progress bar to nakata",
							date: "11-20 20:42",
							closed: "11-20 20:42",
							opened: "11-20 19:50",
							age: "38m",
							messages: 18,
							recap: "Wired stderr tqdm parser into MCP tool cards and status bar.",
							lastContent: "Live deploy 684c5293 verified.",
						},
						{
							id: "e5f6a7b8-0000",
							seq: 41,
							label: "investigate startup skill flash",
							date: "11-20 20:10",
							age: "1h",
							activeHolder: { pid: 9912, tty: "ttys004" },
						},
					],
					allSessions: [],
					externalSessions: [],
				},
			}),
			{ width: 112, height: 28, theme: svelka.legacyTheme },
		);
		expect(pickerView).toHaveLength(28);
		const pickerJoined = pickerView.join("\n");
		const pickerPlain = stripVTControlCharacters(pickerJoined);
		expect(pickerJoined).toContain(bgSgr(svelka.panelBg));
		expect(pickerJoined).toContain(bgSgr(svelka.accentPrimary));
		expect(pickerJoined).toContain(fgSgr(svelka.canvasBg));
		expect(pickerJoined).toContain(bgSgr(svelka.codeBg));
		expect(pickerPlain).toContain("● Sessions");
		expect(pickerPlain).toContain("▸ #42");
		expect(pickerPlain).toContain("11-20 20:42 · 38m");
		expect(pickerPlain).toContain("Closed 11-20 20:42");
		expect(pickerPlain).toContain("Summary");
		expect(pickerPlain).toContain("Started with");
		expect(pickerPlain).toContain("Ended with");
		expect(pickerPlain).toContain("● live");
		expect(pickerPlain).not.toContain("[open]");
		for (const row of pickerView) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(112);
		}

		// Delete confirmation switches the selected row highlight to error accent.
		const deleteConfirmView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				sessionPicker: {
					selected: 0,
					tab: "local",
					confirmDelete: { id: "a1b2c3d4-0000", label: "MCP progress streaming" },
					sessions: [
						{
							id: "a1b2c3d4-0000",
							seq: 42,
							title: "MCP progress streaming",
							label: "add live loading weights progress bar to nakata",
							date: "11-20 20:42",
							closed: "11-20 20:42",
							age: "38m",
						},
					],
				},
			}),
			{ width: 100, height: 24, theme: svelka.legacyTheme },
		);
		const deleteJoined = deleteConfirmView.join("\n");
		expect(deleteJoined).toContain(bgSgr(svelka.accentError));
		expect(stripVTControlCharacters(deleteJoined)).toContain("Delete? y/n");

		// Narrow viewport (e.g. mobile SSH) clips cleanly without overflowing width.
		const narrowView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				sessionPicker: {
					selected: 0,
					tab: "local",
					sessions: [
						{
							id: "tr-01",
							seq: 7,
							title: "Türkçe başlık ve 🚀 geniş karakter testi",
							label: "uzun içerik",
							date: "11-21 12:30",
							closed: "11-21 12:30",
							age: "5m",
							messages: 9,
						},
					],
					allSessions: [
						{ id: "tr-02", seq: 8, label: "other workspace", date: "11-21 12:00", age: "35m" },
					],
				},
			}),
			{ width: 58, height: 20, theme: svelka.legacyTheme },
		);
		expect(narrowView).toHaveLength(20);
		expect(narrowView.join("\n")).toContain(bgSgr(svelka.accentPrimary));
		for (const row of narrowView) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(58);
		}

		// Clickable hit-maps report exact 1-based screen coordinates for /resume tabs & rows
		// and /usage panel tabs so taps work cleanly in Termius and desktop terminals.
		let pickerHitMap: SessionPickerHitMap | null = null;
		const hitRendered = renderTui3View(
			baseViewState({
				themeName: "svelka",
				sessionPicker: {
					selected: 0,
					tab: "local",
					sessions: [
						{ id: "s1", seq: 10, title: "First session", label: "first", date: "11-21 12:00", age: "5m" },
						{ id: "s2", seq: 9, title: "Second session", label: "second", date: "11-21 11:00", age: "1h" },
					],
					allSessions: [
						{ id: "s3", seq: 3, title: "Other dir", label: "other", date: "11-21 10:00", age: "2h" },
					],
				},
			}),
			{
				width: 112,
				height: 28,
				theme: svelka.legacyTheme,
				onSessionPickerHitMap: (m) => {
					pickerHitMap = m;
				},
			},
		);
		expect(pickerHitMap).not.toBeNull();
		expect(pickerHitMap!.tabRow).toBeGreaterThan(0);
		expect(pickerHitMap!.tabs.map((t) => t.tab)).toEqual(["local", "all"]);
		const tabLinePlain = stripVTControlCharacters(hitRendered[pickerHitMap!.tabRow - 1] ?? "");
		expect(tabLinePlain).toContain("This dir 2");
		expect(tabLinePlain).toContain("Other 1");
		const otherTab = pickerHitMap!.tabs.find((t) => t.tab === "all")!;
		expect(tabLinePlain.slice(otherTab.startCol - 1, otherTab.endCol)).toContain("Other 1");
		expect(pickerHitMap!.rows).toHaveLength(2);
		expect(stripVTControlCharacters(hitRendered[pickerHitMap!.rows[1]!.row - 1] ?? "")).toContain("Second session");

		let insightsHitMap: InsightsPanelHitMap | null = null;
		const usageRendered = renderTui3View(
			baseViewState({
				themeName: "svelka",
				insightsPanel: {
					tab: "usage",
					range: "7d",
					statsView: "overview",
					focus: "tabs",
					copyNote: "",
					scroll: 0,
					version: "0.1.34",
					sessionId: "abc12345",
					cwd: "/Users/dev",
					model: "gpt-5",
					provider: "openai",
					permissionMode: "auto",
					toolCount: 20,
					commandCount: 30,
					mcpConnected: 1,
					mcpDeferred: 0,
					mcpConnectedNames: ["wire"],
					mcpDeferredNames: [],
					projectSessions: 5,
					diagnostics: [],
					usage: {
						input: 1000,
						output: 500,
						cacheHit: 400,
						cacheMiss: 100,
						context: 12000,
						costUsd: 0.05,
						apiDurationMs: 2500,
						turns: 4,
						codeChanges: { files: 1, added: 10, removed: 2 },
					},
					durationMs: 60000,
					durationTruncated: false,
					planUsage: { state: "none" },
					activity: {
						lifetime: 0,
						peak: 0,
						streak: 0,
						bestStreak: 0,
						longestTaskMs: 0,
						models: new Map(),
						daily: new Map(),
						dailyCost: new Map(),
					},
					recentCost: { today: 0, week: 0, month: 0 },
				},
			}),
			{
				width: 104,
				height: 28,
				theme: svelka.legacyTheme,
				onInsightsPanelHitMap: (m) => {
					insightsHitMap = m;
				},
			},
		);
		expect(insightsHitMap).not.toBeNull();
		expect(insightsHitMap!.tabs.map((t) => t.tab)).toEqual(["settings", "status", "config", "usage", "stats"]);
		const insightsTabLine = stripVTControlCharacters(usageRendered[insightsHitMap!.row - 1] ?? "");
		for (const th of insightsHitMap!.tabs) {
			const label = `${th.tab[0]!.toUpperCase()}${th.tab.slice(1)}`;
			expect(insightsTabLine.slice(th.startCol - 1, th.endCol)).toContain(label);
		}

		// Selecting the active-holder row explains clearly in the preview that another terminal holds it.
		const liveSelectedView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				sessionPicker: {
					selected: 1,
					tab: "local",
					sessions: [
						{ id: "a1", seq: 42, label: "first", date: "11-20 20:42", age: "38m" },
						{
							id: "e5",
							seq: 41,
							label: "investigate startup skill flash",
							opened: "11-20 20:01",
							activeHolder: { pid: 9912, tty: "ttys004" },
						},
					],
				},
			}),
			{ width: 112, height: 28, theme: svelka.legacyTheme },
		);
		const livePlain = stripVTControlCharacters(liveSelectedView.join("\n"));
		expect(livePlain).toContain("Running in another terminal");
		expect(livePlain).toContain("PID 9912");

		// Full-screen /sessions panel renders natively on TUI3 surfaces at exact viewport height.
		const now = Date.now();
		const panelView = renderTui3View(
			baseViewState({
				themeName: "svelka",
				sessionPanel: {
					sessions: [
						{
							id: "a1b2c3d4-0000",
							seq: 42,
							title: "MCP progress streaming",
							firstUserLine: "add live loading weights progress bar",
							mtimeMs: now - 60_000,
							closedAt: now - 60_000,
						},
					],
					index: 0,
					filter: "",
					filtering: false,
					confirmDelete: null,
					detailLoading: null,
					detail: {
						id: "a1b2c3d4-0000",
						title: "MCP progress streaming",
						openedAt: now - 300_000,
						closedAt: now - 60_000,
						lastSeenAt: now - 60_000,
						closeEstimated: false,
						count: 12,
						userCount: 5,
						assistantCount: 5,
						toolCount: 2,
						truncated: false,
						firstContent: "add live loading weights progress bar",
						lastContent: "Live deploy verified.",
						lastOutputs: [],
						recap: "Completed MCP stderr progress streaming.",
					},
				},
			}),
			{ width: 112, height: 24, theme: svelka.legacyTheme },
		);
		expect(panelView).toHaveLength(24);
		expect(panelView.join("\n")).toContain(bgSgr(svelka.panelBg));
		expect(panelView.join("\n")).toContain(bgSgr(svelka.accentPrimary));
		expect(panelView.join("\n")).toContain(fgSgr(svelka.canvasBg));
		expect(stripVTControlCharacters(panelView.join("\n"))).toContain("▸ #42");
		expect(stripVTControlCharacters(panelView.join("\n"))).toContain("Closed ");
		expect(stripVTControlCharacters(panelView.join("\n"))).toContain("Summary");
	});

	test("tui3 source modules contain zero occurrences of banned legacy terminology, diamonds, or Nocturne Studio", () => {
		const dir = new URL(".", import.meta.url).pathname;
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
			const content = readFileSync(join(dir, file), "utf8");
			expect(content.toLowerCase()).not.toContain("par" + "ity");
			expect(content.toLowerCase()).not.toContain("open" + "code");
			expect(content).not.toMatch(/[◆◇◈♦◊❖]/);
			expect(content).not.toContain("Nocturne Studio");
		}
	});

	test("BashOutput groups coalesce repeated consecutive polls into one summarized line and keep distinct ids separate", () => {
		const svelka = getTui3Theme("svelka");
		const repeatedExpanded = renderTui3ToolRow(
			makeRow({
				id: "wait-1",
				kind: "tool",
				name: "@activity:wait",
				activityPhase: "wait",
				activityTitle: "Waited bg_0007",
				collapsed: false,
				group: [
					{ name: "BashOutput", preview: "bg_0007", status: "complete", durationMs: 400, summary: "running" },
					{ name: "BashOutput", preview: "bg_0007", status: "complete", durationMs: 400, summary: "running" },
					{ name: "BashOutput", preview: "bg_0007", status: "complete", durationMs: 400, summary: "running" },
					{ name: "BashOutput", preview: "bg_0007", status: "complete", durationMs: 400, summary: "running" },
					{ name: "BashOutput", preview: "bg_0007", status: "complete", durationMs: 600, summary: "exit 0" },
				],
			}),
			96,
			svelka,
			false,
		).map((l) => stripVTControlCharacters(l));
		const joined = repeatedExpanded.join("\n");
		expect(joined).toContain("Waited background");
		expect(joined).toContain("Bg output background");
		expect(joined).toContain("×5");
		expect(joined).toContain("exit 0");
		expect(joined).toContain("2.2s");
		expect(repeatedExpanded.filter((l) => l.includes("Bg output background"))).toHaveLength(1);

		const collapsedSingleWait = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({
					id: "wait-single-collapsed",
					kind: "tool",
					name: "@activity:wait",
					activityPhase: "wait",
					activityTitle: "Waited bg_0000",
					collapsed: true,
					group: [{ name: "BashOutput", preview: "bg_0000", status: "complete", summary: "running" }],
				}),
				96,
				svelka,
				false,
			).join("\n"),
		);
		expect(collapsedSingleWait).toContain("Waited background");
		expect(collapsedSingleWait).toContain("running");
		expect(collapsedSingleWait).not.toContain("Bg output");

		const collapsedWait = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({
					id: "wait-collapsed",
					kind: "tool",
					name: "@activity:wait",
					activityPhase: "wait",
					activityTitle: "Waited bg_0007",
					collapsed: true,
					group: [
						{ name: "BashOutput", preview: "bg_0007", status: "complete", summary: "running" },
						{ name: "BashOutput", preview: "bg_0007", status: "complete", summary: "running" },
					],
				}),
				96,
				svelka,
				false,
			).join("\n"),
		);
		expect(collapsedWait).toContain("Waited background");
		expect(collapsedWait).toContain("×2");
		expect(collapsedWait).toContain("running");

		const distinctWait = renderTui3ToolRow(
			makeRow({
				id: "wait-distinct",
				kind: "tool",
				name: "@activity:wait",
				activityPhase: "wait",
				activityTitle: "Waited",
				collapsed: false,
				group: [
					{ name: "BashOutput", preview: "bg_0001", status: "complete", summary: "running" },
					{ name: "BashOutput", preview: "bg_0002", status: "complete", summary: "exit 0" },
				],
			}),
			96,
			svelka,
			false,
		).map((l) => stripVTControlCharacters(l));
		expect(distinctWait.filter((l) => l.includes("Bg output background"))).toHaveLength(1);
		expect(distinctWait.join("\n")).toContain("×2");
	});

	test("grouped Bash cards strip duplicated header commands, render $ cmd + tailed output, and coalesce repeats", () => {
		const svelka = getTui3Theme("svelka");
		const singleBash = renderTui3ToolRow(
			makeRow({
				id: "bash-grp-1",
				kind: "tool",
				name: "@activity:inspect",
				activityPhase: "inspect",
				activityTitle: "Checked ls -la /tmp",
				collapsed: false,
				group: [
					{
						name: "Bash",
						preview: "ls -la /tmp",
						status: "complete",
						resultLineCount: 3,
						durationMs: 250,
						output: "alpha\nbeta\ngamma",
					},
				],
			}),
			92,
			svelka,
			false,
		).map((l) => stripVTControlCharacters(l));
		const singlePlain = singleBash.join("\n");
		expect(singlePlain).toContain("Checked ▾");
		expect(singlePlain).not.toContain("Checked ls -la /tmp");
		expect(singlePlain).not.toContain("Shell ls -la /tmp");
		expect(singlePlain).toContain("$ ls -la /tmp");
		expect(singlePlain).toContain("3 lines");
		expect(singlePlain).toContain("250ms");
		expect(singlePlain).toContain("alpha");
		expect(singlePlain).toContain("gamma");

		const repeatedBash = renderTui3ToolRow(
			makeRow({
				id: "bash-grp-repeat",
				kind: "tool",
				name: "@activity:run",
				activityPhase: "run",
				activityTitle: "Ran pwd",
				collapsed: false,
				group: [
					{ name: "Bash", preview: "pwd", status: "complete", durationMs: 120, output: "/tmp" },
					{ name: "Bash", preview: "pwd", status: "complete", durationMs: 140, output: "/tmp" },
					{ name: "Bash", preview: "pwd", status: "complete", durationMs: 160, output: "/tmp" },
				],
			}),
			92,
			svelka,
			false,
		).map((l) => stripVTControlCharacters(l));
		const repeatPlain = repeatedBash.join("\n");
		expect(repeatPlain).toContain("Ran ▾");
		expect(repeatPlain).toContain("×3");
		expect(repeatPlain).toContain("$ pwd");
		expect(repeatedBash.filter((l) => l.includes("$ pwd"))).toHaveLength(1);

		const multiBash = renderTui3ToolRow(
			makeRow({
				id: "bash-grp-multi",
				kind: "tool",
				name: "@activity:inspect",
				activityPhase: "inspect",
				activityTitle: "Checked",
				collapsed: false,
				group: [
					{ name: "Bash", preview: "git status", status: "complete", durationMs: 110 },
					{ name: "Bash", preview: "wc -l file.ts", status: "complete", durationMs: 130 },
				],
			}),
			92,
			svelka,
			false,
		).map((l) => stripVTControlCharacters(l));
		const multiPlain = multiBash.join("\n");
		expect(multiPlain).toContain("├─ $ git status");
		expect(multiPlain).toContain("└─ $ wc -l file.ts");
		expect(multiPlain).not.toContain("Shell git status");

		const collapsedBash = stripVTControlCharacters(
			renderTui3ToolRow(
				makeRow({
					id: "bash-grp-collapsed",
					kind: "tool",
					name: "@activity:inspect",
					activityPhase: "inspect",
					activityTitle: "Checked ls -la /tmp",
					collapsed: true,
					group: [
						{ name: "Bash", preview: "ls -la /tmp", status: "complete", resultLineCount: 3, durationMs: 250 },
						{ name: "Bash", preview: "ls -la /tmp", status: "complete", resultLineCount: 3, durationMs: 250 },
						{ name: "Bash", preview: "ls -la /tmp", status: "complete", resultLineCount: 3, durationMs: 250 },
					],
				}),
				92,
				svelka,
				false,
			).join("\n"),
		);
		expect(collapsedBash).toContain("● $ ls -la /tmp");
		expect(collapsedBash).toContain("×3");
		expect(collapsedBash).toContain("3 lines");
		expect(collapsedBash).toContain("▸");
		expect(collapsedBash).not.toContain("Checked");
	});

	test("native TUI3 insights/usage panel adapts across dark/light themes, wide/narrow layouts, all tabs, and bounded scroll", () => {
		const samplePanel = {
			tab: "usage" as const,
			range: "all" as const,
			statsView: "overview" as const,
			focus: "tabs" as const,
			copyNote: "",
			version: "0.1.34",
			cwd: "/Users/dev/repo",
			sessionId: "ses-1",
			model: "claude-opus-4-6",
			provider: "anthropic",
			permissionMode: "bypassPermissions",
			toolCount: 42,
			commandCount: 28,
			mcpConnected: 1,
			mcpDeferred: 1,
			mcpConnectedNames: ["wire"],
			mcpDeferredNames: ["mnemonics"],
			diagnostics: [],
			usage: {
				input: 24_000,
				output: 6_000,
				cacheHit: 18_000,
				cacheMiss: 6_000,
				turns: 10,
				context: 48_000,
				costUsd: 0.245,
				apiDurationMs: 120_000,
				codeChanges: { files: 4, added: 85, removed: 12 },
			},
			activity: {
				lifetime: 400_000,
				peak: 100_000,
				streak: 5,
				bestStreak: 9,
				longestTaskMs: 600_000,
				models: new Map([
					["claude-opus-4-6", { turns: 15, tokens: 250_000 }],
					["deepseek-v4", { turns: 6, tokens: 80_000 }],
				]),
				daily: new Map([[new Date().toISOString().slice(0, 10), 45_000]]),
				dailyCost: new Map([[new Date().toISOString().slice(0, 10), 0.75]]),
			},
			durationMs: 300_000,
			durationTruncated: false,
			projectSessions: 12,
			recentCost: { today: 0.75, week: 4.2, month: 18.9 },
			planUsage: { state: "ready" as const, limit: 10, usage: 8.5 },
		};

		for (const name of ["svelka", "nocturne", "zen", "daylight"] as const) {
			const t = getTui3Theme(name);
			const wide = renderTui3View(
				baseViewState({ themeName: name, insightsPanel: samplePanel }),
				{ width: 112, height: 28, theme: t.legacyTheme },
			);
			expect(wide).toHaveLength(28);
			const joined = wide.join("\n");
			const plain = stripVTControlCharacters(joined);
			expect(joined).toContain(bgSgr(t.canvasBg));
			expect(joined).toContain(bgSgr(t.panelBg));
			expect(joined).toContain(bgSgr(t.elevatedBg));
			expect(joined).toContain(bgSgr(t.codeBg));
			expect(plain).toContain("● Usage");
			expect(plain).toContain("48.0K (44% of 110K)");
			expect(plain).toContain("75% hit");
			expect(plain).toContain("7-day token trend");
			expect(plain).toContain("Top models (all sessions)");
			expect(plain).toContain("Heads up: less than 15% cap left");
			expect(plain).toContain("5d streak");
		}

		// Zero monthly cap never renders NaN or Infinity
		const svelka = getTui3Theme("svelka");
		const zeroCapPlain = stripVTControlCharacters(
			renderTui3InsightsPanel(
				{ ...samplePanel, planUsage: { state: "ready", limit: 0, usage: 0 } },
				100,
				26,
				svelka,
			).join("\n"),
		);
		expect(zeroCapPlain).toContain("zero cap");
		expect(zeroCapPlain).not.toContain("NaN");
		expect(zeroCapPlain).not.toContain("Infinity");

		// Narrow mobile viewport scrolls cleanly with pinned header & footer
		const maxScroll = tui3InsightsMaxScroll(samplePanel, 58, 18, svelka);
		expect(maxScroll).toBeGreaterThan(0);
		const scrolled = renderTui3InsightsPanel(
			{ ...samplePanel, focus: "content", scroll: maxScroll },
			58,
			18,
			svelka,
		);
		expect(scrolled).toHaveLength(18);
		const scrolledPlain = stripVTControlCharacters(scrolled.join("\n"));
		expect(scrolledPlain).toContain("Usage");
		expect(scrolledPlain).toContain("Top models");
		expect(scrolledPlain).toContain("esc close");

		// Every other tab renders cleanly at exact height
		for (const tab of ["settings", "status", "config", "stats"] as const) {
			const tabLines = renderTui3InsightsPanel(
				{ ...samplePanel, tab },
				104,
				26,
				svelka,
			);
			expect(tabLines).toHaveLength(26);
		}
		const statsModels = stripVTControlCharacters(
			renderTui3InsightsPanel(
				{ ...samplePanel, tab: "stats", statsView: "models" },
				104,
				26,
				svelka,
			).join("\n"),
		);
		expect(statsModels).toContain("Favorite model");
		expect(statsModels).toContain("claude-opus-4-6");
	});

	test("hides ※ recap: system cards from transcript", () => {
		const svelka = getTui3Theme("svelka");
		const lines = renderTui3Row(
			makeRow({
				id: "recap-1",
				kind: "system",
				content: "※ recap:\n**Goal & Scope**\n- Fix `src/recap/recap.ts` flow.",
			}),
			88,
			svelka,
		);
		expect(lines).toEqual([]);
	});

	test("wraps code fences, activity narration, tool output, diffs, and overlays to narrow widths without clipping", () => {
		const theme = getTui3Theme("eva");
		const flatten = (lines: string[]) =>
			lines.map((l) => stripVTControlCharacters(l).replace(/[▎│]/g, "").trim()).join("");

		// Code fence
		const codeLines = renderTui3Markdown(
			"```ts\nconst veryLongVariableName = computeSomethingImportantWithManyParameters(firstArg, secondArg, thirdArg);\n```",
			50,
			theme,
		);
		expect(codeLines.length).toBeGreaterThanOrEqual(4);
		expect(codeLines.every((l) => visibleWidth(l) === 50)).toBe(true);
		const codeText = flatten(codeLines);
		expect(codeText).toContain("veryLongVariableName");
		expect(codeText).toContain("thirdArg);");

		// Phased activity narration (no single-line ellipsis cut)
		const phased = renderTui3Row(
			makeRow({
				id: "act-phase",
				kind: "activity",
				phase: "investigating",
				content: "Önce tüm dosyaları tarayıp terminal genişliği değiştiğinde neden alt satıra kaymadığını kontrol ediyorum.",
			}),
			50,
			theme,
		);
		expect(phased.length).toBeGreaterThanOrEqual(4);
		const phasedPlain = phased.map((l) => stripVTControlCharacters(l)).join(" ");
		expect(phasedPlain).not.toContain("…");
		expect(phasedPlain).toContain("kontrol ediyorum.");

		// Quiet multi-line activity (no lost chars on continuation lines, keeps all lines)
		const quiet = renderTui3Row(
			makeRow({
				id: "act-quiet",
				kind: "activity",
				importance: "quiet",
				content: "Bu sessiz aktivite satırı oldukça uzun ve terminal daraltıldığında ikinci satıra geçince kesiliyor mu bakalım.\nİkinci satır burada.",
			}),
			50,
			theme,
		);
		const quietPlain = quiet.map((l) => stripVTControlCharacters(l)).join(" ");
		expect(quietPlain).toContain("geçince");
		expect(quietPlain).toContain("İkinci satır burada.");

		// Tool shell output, Read preview, and inline collapsed tool
		const bashCard = renderTui3Row(
			makeRow({
				id: "bash-wrap",
				kind: "tool",
				name: "Bash",
				preview: "ls -la /Users/macmini/Projects/nakata-oss/src/tui3/something/very/long/path/here",
				content: "OUTPUT_START_1234567890_MIDDLE_ABCDEFGHIJKLMNOP_OUTPUT_END_XYZ",
				collapsed: false,
			}),
			50,
			theme,
		);
		expect(flatten(bashCard)).toContain("OUTPUT_END_XYZ");
		expect(flatten(bashCard)).toContain("long/path/here");

		const readCard = renderTui3Row(
			makeRow({
				id: "read-wrap",
				kind: "tool",
				name: "Read",
				preview: "src/tui3/markdown.ts",
				content: "export function renderVeryLongFunctionSignature(paramOne: string, paramTwo: number, paramThree: boolean): string[] {",
				collapsed: false,
			}),
			50,
			theme,
		);
		expect(flatten(readCard)).toContain("1 line");
		expect(flatten(readCard)).toContain("paramThree: boolean");

		const inlineRead = renderTui3Row(
			makeRow({
				id: "read-inline-wrap",
				kind: "tool",
				name: "Read",
				preview: "/Users/macmini/Projects/nakata-oss/src/tui3/very-long-filename-that-gets-clipped.ts",
				content: "a\nb\nc",
				collapsed: true,
			}),
			50,
			theme,
		);
		expect(inlineRead.length).toBeGreaterThanOrEqual(2);
		expect(flatten(inlineRead)).toContain("clipped.ts");

		// Unified and split diffs wrap long changed lines without losing tail tokens
		clearTui3DiffCache();
		const longDiff =
			"--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n" +
			"-const oldLongName = calculateSomethingVeryLong(alpha, beta, gamma);\n" +
			"+const newLongName = calculateSomethingEvenLonger(alpha, beta, gamma, delta);";
		const unifiedLines = renderTui3InlineDiff(longDiff, "src/app.ts", 44, theme, false, "unified");
		expect(unifiedLines.every((l) => visibleWidth(l) === 44)).toBe(true);
		expect(flatten(unifiedLines)).toContain("delta);");

		const splitLines = renderTui3InlineDiff(longDiff, "src/app.ts", 60, theme, false, "split");
		expect(splitLines.every((l) => visibleWidth(l) === 60)).toBe(true);
		expect(splitLines.map((l) => stripVTControlCharacters(l)).join("")).toContain("delta);");

		// Live tool overlay wraps output instead of clipping
		const overlayLines = renderTui3ToolOverlay(
			{
				visible: true,
				entries: [
					{
						id: "ov-1",
						name: "Bash",
						status: "live",
						preview: "echo hello",
						output: "LIVE_OUTPUT_START_1234567890_MIDDLE_ABCDEF_LIVE_END",
					},
				],
			},
			48,
			theme,
			10,
		);
		expect(overlayLines.length).toBeGreaterThanOrEqual(3);
		expect(flatten(overlayLines)).toContain("LIVE_END");

		// Transcript cache re-wraps on resize (120 -> 48 -> 120)
		const cache = new Tui3TranscriptCache();
		const resizeRow = makeRow({
			id: "resize-1",
			kind: "assistant",
			content: "```ts\nconst veryLongLineForResize = doSomethingWithMultipleArguments(one, two, three, four);\n```",
		});
		const wide = cache.render(resizeRow, 120, theme, 0, 0, false);
		const narrow = cache.render(resizeRow, 48, theme, 0, 0, false);
		const wideAgain = cache.render(resizeRow, 120, theme, 0, 0, false);
		expect(narrow.length).toBeGreaterThan(wide.length);
		expect(wideAgain.length).toBe(wide.length);
		expect(flatten(narrow)).toContain("four);");
	});

	test("collapses verbose <system-reminder> user/steered rows into a compact reminder line", () => {
		const theme = getTui3Theme("svelka");
		const hugeBody = Array.from({ length: 80 }, (_, i) => `stdout line ${i + 1}`).join("\n");
		const reminderRow = makeRow({
			id: "rem-1",
			kind: "user",
			steered: true,
			content: `<system-reminder>Background process bg_0001 completed successfully after 12s. Command: go test ./...\n${hugeBody}</system-reminder>`,
		});
		const rendered = renderTui3Row(reminderRow, 100, theme, 0, 0, false);
		const plain = rendered.map((l) => stripVTControlCharacters(l)).join("\n");
		expect(rendered.length).toBeLessThanOrEqual(3);
		expect(plain).toContain("↳ reminder");
		expect(plain).toContain("Background process bg_0001 completed successfully");
		expect(plain).toContain("(+80 lines)");
		expect(plain).not.toContain("<system-reminder>");
		expect(plain).not.toContain("stdout line 40");

		const mixedRow = makeRow({
			id: "rem-2",
			kind: "user",
			content: "fix the build\n<system-reminder>internal harness note\nline 2</system-reminder>",
		});
		const mixedPlain = renderTui3Row(mixedRow, 100, theme, 0, 0, false)
			.map((l) => stripVTControlCharacters(l))
			.join("\n");
		expect(mixedPlain).toContain("fix the build");
		expect(mixedPlain).not.toContain("<system-reminder>");
		expect(mixedPlain).not.toContain("internal harness note");

		const nestedCloseRow = makeRow({
			id: "rem-3",
			kind: "user",
			steered: true,
			content:
				"<system-reminder>Background process bg_000t completed successfully after 0s.\nstdout:\nconst re = /</system-reminder>/;\nline 2\nline 3</system-reminder>",
		});
		const nestedPlain = renderTui3Row(nestedCloseRow, 100, theme, 0, 0, false)
			.map((l) => stripVTControlCharacters(l))
			.join("\n");
		expect(nestedPlain).toContain("↳ reminder");
		expect(nestedPlain).not.toContain("<system-reminder>");
		expect(nestedPlain).not.toContain("line 3");

		const unclosedRow = makeRow({
			id: "rem-4",
			kind: "system",
			content: "<system-reminder>Background process bg_000u completed successfully after 0s.\nstdout:\nfile1\nfile2\nfile3",
		});
		const unclosedPlain = renderTui3Row(unclosedRow, 100, theme, 0, 0, false)
			.map((l) => stripVTControlCharacters(l))
			.join("\n");
		expect(unclosedPlain).toContain("↳ reminder");
		expect(unclosedPlain).toContain("(+4 lines)");
		expect(unclosedPlain).not.toContain("file3");
	});

	test("expands diff tabs cleanly without terminal overflow and keeps split wrap rectangles even", () => {
		clearTui3DiffCache();
		const graphite = getTui3Theme("graphite");
		const tabDiff =
			"@@ -10,3 +10,3 @@\n" +
			" \tconst base = 1;\n" +
			"-\t\tconst oldVeryLongFunction = computeSomething(alphaArg, betaArg);\n" +
			"+\t\tconst newVeryLongFunction = computeSomething(alphaArg, betaArg, gammaArg);";

		for (const mode of ["split", "unified"] as const) {
			const lines = renderTui3InlineDiff(tabDiff, "src/app.ts", 80, graphite, false, mode);
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				const plain = stripVTControlCharacters(line);
				expect(plain).not.toContain("\t");
				expect(visibleWidth(line)).toBe(80);
			}
		}

		// Card wrapper with tab diff preserves exact outer width and zero raw tabs.
		const editRow = renderTui3ToolRow(
			makeRow({
				id: "tab-edit-card",
				kind: "tool",
				name: "Edit",
				preview: "src/app.ts",
				collapsed: false,
				diff: tabDiff,
			}),
			88,
			graphite,
		);
		for (const line of editRow) {
			expect(stripVTControlCharacters(line)).not.toContain("\t");
			expect(visibleWidth(line)).toBe(88);
		}
	});

	test("styles Grep/Searched/Bash(grep) without red error tones and compacts long inline grep patterns", () => {
		const graphite = getTui3Theme("graphite");
		const longPattern =
			"enable-async-dns|chrome://flags|example\\.com|browser_navigate|nakata\\.app/pro|cua-driver|very-long-regex-suffix";

		const inlineGrep = renderTui3ToolRow(
			makeRow({
				id: "grep-inline-long",
				kind: "tool",
				name: "Grep",
				preview: longPattern,
				content: "src/a.ts:1\nsrc/b.ts:2\nsrc/c.ts:3",
				collapsed: true,
			}),
			100,
			graphite,
		);
		expect(inlineGrep).toHaveLength(1);
		expect(inlineGrep[0]).toContain(fgSgr(graphite.accentPrimary));
		expect(inlineGrep[0]).toContain(fgSgr(graphite.accentSecondary));
		expect(inlineGrep[0]).not.toContain(fgSgr(graphite.accentError));
		expect(stripVTControlCharacters(inlineGrep[0]!)).toContain("…");

		// Grouped Grep via real buildActivityStream keeps collapsed search single-line and non-red.
		const grouped = buildActivityStream([
			makeRow({
				id: "grep-group-1",
				kind: "tool",
				name: "Grep",
				preview: longPattern,
				content: "4 matches",
				collapsed: true,
			}),
		]);
		const renderedGroup = renderTui3ToolRow(grouped[0]!, 100, graphite);
		expect(renderedGroup).toHaveLength(1);
		expect(renderedGroup[0]).toContain(fgSgr(graphite.accentPrimary));
		expect(renderedGroup[0]).toContain(fgSgr(graphite.accentSecondary));
		expect(renderedGroup[0]).not.toContain(fgSgr(graphite.accentError));

		// Collapsed Bash grep gets non-red syntax coloring and stays on 1 compact line.
		const bashGrouped = buildActivityStream([
			makeRow({
				id: "bash-grep-1",
				kind: "tool",
				name: "Bash",
				preview: `rg -n "${longPattern}" src/tui3/ src/tui2/`,
				content: "hit",
				collapsed: true,
			}),
		]);
		const renderedBash = renderTui3ToolRow(bashGrouped[0]!, 100, graphite);
		expect(renderedBash).toHaveLength(1);
		expect(renderedBash[0]).toContain(fgSgr(graphite.syntax.function));
		expect(renderedBash[0]).toContain(fgSgr(graphite.syntax.string));
		expect(renderedBash[0]).not.toContain(fgSgr(graphite.accentError));
	});
});

describe("wrapPlain surrogate boundary", () => {
	test("never splits an emoji across wrapped code-surface lines", () => {
		const theme = getTui3Theme("nocturne");
		for (const width of [8, 9, 10, 12, 16, 24]) {
			const lines = renderTui3Permission(
				{ toolName: "Bash", detail: `😀${"b".repeat(6)}`, resolve: () => {} },
				width,
				theme,
				0,
			);
			for (const line of lines) {
				const plain = stripVTControlCharacters(line);
				for (let i = 0; i < plain.length; i++) {
					const code = plain.charCodeAt(i);
					const isHigh = code >= 0xd800 && code <= 0xdbff;
					const isLow = code >= 0xdc00 && code <= 0xdfff;
					if (isHigh) expect(plain.charCodeAt(i + 1) >= 0xdc00 && plain.charCodeAt(i + 1) <= 0xdfff).toBe(true);
					if (isLow) expect(plain.charCodeAt(i - 1) >= 0xd800 && plain.charCodeAt(i - 1) <= 0xdbff).toBe(true);
				}
			}
		}
	});
});

test("Bash preview folds at two seconds while status and requested output remain available", async () => {
	const { createToolOverlayController } = await import("../tui2/tool-overlay.ts");
	const ctl = createToolOverlayController(() => 1000);
	const theme = getTui3Theme("svelka");
	const frame = (now: number) => renderTui3View(baseViewState({
		themeName: "svelka", busy: true, busyElapsedMs: now + 5000, animationTimeMs: now,
		rows: [makeRow({ id: "u", kind: "user", content: "run" })], toolOverlay: ctl.overlay,
	}), { width: 108, height: 32, theme: theme.legacyTheme }).map(line => stripVTControlCharacters(line)).join("\n");
	ctl.upsertTool("a", "Bash", "cd src && sleep 8");
	expect(frame(2999)).toContain("ctrl+b for details");
	ctl.appendOutput("a", "job-still-running");
	const folded = frame(3000);
	expect(folded).not.toContain("ctrl+b for details");
	expect(folded).toContain("sleep 8");
	expect(folded).not.toContain("job-still-running");
	ctl.overlay.visible = true;
	expect(frame(7000)).toContain("job-still-running");
	ctl.overlay.visible = false;
	ctl.finishTool("a", false);
	expect(frame(9000)).not.toContain("sleep 8");
});
