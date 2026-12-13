import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { ansiVisibleWidth } from "./markdown.ts";
import type { TranscriptScrollLayout } from "./scroll-anchor.ts";
import { colorToAnsi, getTheme, themeNames } from "./shared/theme.ts";
import {
	isToolCallLine,
	paintScreenCanvas,
	renderInput,
	renderStatusBar,
	renderTimelineToolRow,
	renderTranscriptRow,
	renderView,
} from "./view.ts";
import type { TranscriptScreenRows, ViewState } from "./view-state.ts";
import { renderLedgerWelcome, renderStudioWelcome, renderZenWelcome } from "./view-welcome.ts";

function rgbBg(color: string): string {
	return colorToAnsi(color, true);
}

describe("013 Precision Ledger theme & presentation", () => {
	test("registers ledger with ledger presentation while keeping monolith on graphite", () => {
		expect(themeNames()).toContain("ledger");
		expect(themeNames()).toContain("monolith");

		const ledger = getTheme("ledger");
		expect(ledger.name).toBe("ledger");
		expect(ledger.presentation).toBe("ledger");
		expect(ledger.screenBg).toBe("rgb(14,16,21)");
		expect(ledger.headerBg).toBe("rgb(9,11,15)");
		expect(ledger.footerBg).toBe("rgb(8,9,13)");
		expect(ledger.surfaceBg).toBe("rgb(23,27,38)");
		expect(ledger.recessedBg).toBe("rgb(9,11,15)");
		expect(ledger.userBg).toBe("rgb(25,29,40)");
		expect(ledger.assistantBg).toBe("rgb(17,20,28)");
		expect(ledger.userRail).toBe("rgb(226,168,74)");
		expect(ledger.pillBg).toBe("rgb(20,24,34)");
		expect(ledger.header).not.toBe(ledger.toolTarget);

		const monolith = getTheme("monolith");
		expect(monolith.name).toBe("monolith");
		expect(monolith.presentation).toBe("graphite");
		expect(monolith.headerBg).toBeUndefined();
		expect(monolith.userRail).toBeUndefined();

		expect(getTheme(undefined).name).toBe("ledger");
		expect(getTheme("default").name).toBe("ledger");

		const variants = ["ledger-emerald"] as const;
		const seenScreenBgs = new Set<string>([ledger.screenBg!]);
		for (const variantName of variants) {
			expect(themeNames()).toContain(variantName);
			const v = getTheme(variantName);
			expect(v.name).toBe(variantName);
			expect(v.presentation).toBe("ledger");
			expect(v.screenBg).toBeDefined();
			expect(v.headerBg).toBeDefined();
			expect(v.footerBg).toBeDefined();
			expect(v.surfaceBg).toBeDefined();
			expect(v.recessedBg).toBeDefined();
			expect(v.hairline).toBeDefined();
			expect(v.userRail).toBeDefined();
			expect(v.pillBg).toBeDefined();
			expect(seenScreenBgs.has(v.screenBg!)).toBe(false);
			seenScreenBgs.add(v.screenBg!);
		}
	});

	test("renderInput keeps 3-row unboxed layout, elevated surfaceBg, and top hairline", () => {
		const theme = getTheme("ledger");
		const rows = renderInput("", 0, 80, theme);
		expect(rows).toHaveLength(3);
		const plain = rows.map(stripVTControlCharacters);
		expect(plain[0]).toBe("─".repeat(80));
		expect(plain[1]?.indexOf("█Ask Nakata…")).toBe(0);
		expect(plain[1]).toContain("enter send");
		expect(plain[2]).toBe(" ".repeat(80));
		for (const row of rows) {
			expect(ansiVisibleWidth(row)).toBe(80);
			expect(row).not.toMatch(/[╭╰]/);
			expect(row).toContain(rgbBg(theme.surfaceBg!));
		}

		const planRows = renderInput("review", 3, 60, theme, [], "plan");
		expect(planRows).toHaveLength(3);
		expect(planRows[1]).toContain(rgbBg("rgb(24,45,72)"));
	});

	test("renderTranscriptRow paints user rail accent, assistant surface, and unboxed headers", () => {
		const theme = getTheme("ledger");
		const now = Date.UTC(2026, 10, 13, 14, 5, 0);

		const userRows = renderTranscriptRow(
			{ id: "u1", kind: "user", revision: 1, status: "complete", content: "inspect the layout", createdAt: now },
			80,
			theme,
		);
		const userJoined = userRows.join("\n");
		const userPlain = stripVTControlCharacters(userJoined);
		expect(userPlain).toContain("▌ PROMPT");
		expect(userPlain).toContain("inspect the layout");
		expect(userJoined).not.toMatch(/[╭╰]/);
		expect(userJoined).toContain(colorToAnsi(theme.userRail!));
		expect(userJoined).not.toContain("\x1b[33m▌");
		expect(userJoined).toContain(rgbBg(theme.userBg));
		for (const r of userRows) expect(ansiVisibleWidth(r)).toBeLessThanOrEqual(80);

		const asstRows = renderTranscriptRow(
			{ id: "a1", kind: "assistant", revision: 1, status: "complete", content: "Look at `src/tui2/view.ts`.", createdAt: now },
			80,
			theme,
		);
		const asstJoined = asstRows.join("\n");
		const asstPlain = stripVTControlCharacters(asstJoined);
		expect(asstPlain).toContain("│ NAKATA");
		expect(asstPlain).toContain("src/tui2/view.ts");
		expect(asstJoined).toContain(rgbBg(theme.assistantBg!));
		for (const r of asstRows) expect(ansiVisibleWidth(r)).toBe(80);
	});

	test("renderTimelineToolRow uses recessed surface, semantic rails, and preserves diff + isToolCallLine", () => {
		const theme = getTheme("ledger");
		const okRows = renderTimelineToolRow(
			{
				id: "t1",
				kind: "tool",
				revision: 1,
				name: "Edit",
				preview: "src/tui2/view.ts",
				status: "complete",
				collapsed: false,
				content: "",
				diff: "@@ -1,2 +1,2 @@\n-old\n+new",
			},
			78,
			theme,
		);
		const okJoined = okRows.join("\n");
		expect(okJoined).toContain(rgbBg(theme.recessedBg!));
		expect(okJoined).toContain(colorToAnsi(theme.toolOk));
		expect(stripVTControlCharacters(okRows[0]!)).toContain("│ ●");
		expect(isToolCallLine(stripVTControlCharacters(okRows[0]!))).toBe(true);
		expect(okJoined).toContain(rgbBg(theme.diffAddBg!));
		for (const r of okRows) expect(ansiVisibleWidth(r)).toBe(78);

		const errRows = renderTimelineToolRow(
			{
				id: "t2",
				kind: "tool",
				revision: 1,
				name: "Bash",
				preview: "bun test",
				status: "error",
				content: "command failed",
			},
			78,
			theme,
		);
		expect(errRows.join("\n")).toContain(colorToAnsi(theme.toolError));
		expect(stripVTControlCharacters(errRows[0]!)).toContain("▌ ✗");
	});

	test("renderStatusBar formats pill segments over footerBg safely across terminal widths", () => {
		const theme = getTheme("ledger");
		for (const w of [24, 40, 80, 120]) {
			const lines = renderStatusBar(
				{
					modelName: "claude-opus-4-6",
					effort: "high",
					cwd: "/tmp/svelka-work",
					permissionMode: "default",
					contextTokens: 32000,
					contextLimit: 200000,
					wireStatus: { on: true, queued: 2, error: false },
					bgShells: 1,
				},
				w,
				theme,
			);
			expect(lines).toHaveLength(1);
			expect(ansiVisibleWidth(lines[0]!)).toBeLessThanOrEqual(w);
			expect(lines[0]).toContain(rgbBg(theme.footerBg!));
			if (w >= 40) {
				expect(lines[0]).toContain(rgbBg(theme.pillBg!));
				expect(stripVTControlCharacters(lines[0]!)).toContain("claude-opus-4-6 ›high");
			}
		}
	});

	test("renderLedgerWelcome renders two-tone wordmark, sessions, and narrow fallback", () => {
		const theme = getTheme("ledger");
		const wide = renderLedgerWelcome(
			[
				{ id: "abc123456789", seq: 1, title: "Refactor TUI layout" },
				{ id: "def987654321", seq: 2, title: "Fix theme tokens" },
			],
			90,
			theme,
			"claude-sonnet-4-6",
			"/Users/macmini/Projects/svelka-work",
		);
		const widePlain = wide.map(stripVTControlCharacters).join("\n");
		expect(widePlain).toContain("Precision Ledger");
		expect(widePlain).toContain("RECENT SESSIONS");
		expect(widePlain).toContain("#1  Refactor TUI layout");
		expect(widePlain).toContain("#2  Fix theme tokens");
		for (const r of wide) expect(ansiVisibleWidth(r)).toBeLessThanOrEqual(90);

		const narrow = renderLedgerWelcome([], 24, theme, "model", "/tmp");
		expect(narrow.map(stripVTControlCharacters).join("\n")).toContain("NAKATA");
		for (const r of narrow) expect(ansiVisibleWidth(r)).toBeLessThanOrEqual(24);
	});

	test("paintScreenCanvas fills active chat viewport with screenBg without clobbering inner surface bg", () => {
		const theme = getTheme("ledger");
		const state: ViewState = {
			rows: [
				{ id: "u1", kind: "user", revision: 1, status: "complete", content: "hi" },
				{ id: "a1", kind: "assistant", revision: 1, status: "complete", content: "hello there" },
			],
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: false,
			modelName: "claude-opus-4-6",
			effort: "medium",
			cwd: "/Users/macmini/Projects/svelka-work",
			menu: null,
			contextTokens: 20_000,
			contextLimit: 100_000,
		};
		const screen = renderView(state, { width: 84, height: 24, theme });
		expect(screen).toHaveLength(24);
		// Row 0 is persistent 1-line workspace header strip on headerBg.
		const topPlain = stripVTControlCharacters(screen[0]!);
		expect(topPlain).toContain("NAKATA");
		expect(topPlain).toContain("svelka-work");
		expect(topPlain).toContain("claude-opus-4-6 ›medium");
		expect(topPlain).toContain("ctx 20%");
		expect(screen[0]).toContain(rgbBg(theme.headerBg!));

		// Empty rows above bottom-anchored chat must carry full screenBg.
		expect(screen[1]).toContain(rgbBg(theme.screenBg!));
		expect(ansiVisibleWidth(screen[1]!)).toBe(84);

		// Inner userBg, assistantBg, and footerBg remain preserved.
		const joined = screen.join("\n");
		expect(joined).toContain(rgbBg(theme.userBg));
		expect(joined).toContain(rgbBg(theme.assistantBg!));
		expect(joined).toContain(rgbBg(theme.footerBg!));
		for (const row of screen) expect(ansiVisibleWidth(row)).toBe(84);

		// Direct unit verification of paintScreenCanvas preservation.
		const mixed = [`${rgbBg("rgb(25,29,40)")}kept\x1b[0m gap`];
		const painted = paintScreenCanvas(mixed, 12, "rgb(14,16,21)")[0]!;
		expect(painted).toContain(rgbBg("rgb(25,29,40)"));
		expect(painted).toContain(rgbBg("rgb(14,16,21)"));
		expect(stripVTControlCharacters(painted)).toBe("kept gap    ");
	});

	test("renderView accounts for sticky header strip in onTranscriptRows, onLayout, hover hit-test, and 3-row mode", () => {
		const theme = getTheme("ledger");
		let transcriptRows: TranscriptScreenRows | null = null;
		let layoutInfo: TranscriptScrollLayout | null = null;

		const baseState: ViewState = {
			rows: [
				{ id: "u1", kind: "user", revision: 1, status: "complete", content: "run check" },
				{
					id: "t1",
					kind: "tool",
					revision: 1,
					name: "Bash",
					preview: "echo ok",
					status: "complete",
					collapsed: false,
					content: "echo ok\nline2",
				},
			],
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: false,
			modelName: "claude-opus-4-6",
			cwd: "/tmp/repo",
			menu: null,
		};

		const initialScreen = renderView(baseState, {
			width: 80,
			height: 24,
			theme,
			onTranscriptRows: (r) => { transcriptRows = r; },
			onLayout: (l) => { layoutInfo = l; },
		});
		expect(transcriptRows).not.toBeNull();
		// Header strip occupies row 1, so transcript must start at row >= 2.
		expect(transcriptRows!.first).toBeGreaterThanOrEqual(2);
		expect(layoutInfo!.contentBias).toBe(3);

		// Find exact 1-based screen row of the Bash tool header and hover it.
		const toolRowIdx = initialScreen.findIndex((line) =>
			stripVTControlCharacters(line).includes("echo ok"),
		);
		expect(toolRowIdx).toBeGreaterThan(0);
		const hoveredScreen = renderView(
			{ ...baseState, hoveredOutputRow: toolRowIdx + 1 },
			{ width: 80, height: 24, theme },
		);
		expect(hoveredScreen[toolRowIdx]).toContain(rgbBg(theme.userBg));

		// Tiny 3-row terminal drops header strip and preserves the composer cursor.
		const tiny = renderView(
			{ ...baseState, rows: [], recentSessions: [], input: "hello", cursor: 5 },
			{ width: 60, height: 3, theme },
		);
		expect(tiny).toHaveLength(3);
		expect(tiny.map(stripVTControlCharacters).join("\n")).toContain("hello█");
	});

	test("017 Editorial Zen renders 10-column typographic margin labels (YOU, TOOL, NAKATA, PROMPT) and welcome", () => {
		expect(themeNames()).toContain("zen");
		expect(themeNames()).not.toContain("zen-paper");

		const zen = getTheme("zen");
		expect(zen.presentation).toBe("zen");
		expect(getTheme("zen-paper").name).toBe("ledger");

		const userLines = renderTranscriptRow(
			{ id: "u1", kind: "user", revision: 1, status: "complete", content: "Simplify layout" },
			80,
			zen,
		).map(stripVTControlCharacters);
		expect(userLines.some((l) => l.startsWith("     YOU  Simplify layout"))).toBe(true);

		const asstLines = renderTranscriptRow(
			{ id: "a1", kind: "assistant", revision: 1, status: "complete", content: "Margin labels active." },
			80,
			zen,
		).map(stripVTControlCharacters);
		expect(asstLines[0]?.startsWith("  NAKATA  Margin labels active.")).toBe(true);

		const toolLines = renderTimelineToolRow(
			{ id: "t1", kind: "tool", revision: 1, name: "Read", preview: "src/tui2/view.ts", status: "complete", content: "" },
			80,
			zen,
		).map(stripVTControlCharacters);
		expect(toolLines[0]?.startsWith("    TOOL  ")).toBe(true);
		expect(isToolCallLine(toolLines[0]!)).toBe(true);

		const inputLines = renderInput("", 0, 80, zen).map(stripVTControlCharacters);
		expect(inputLines).toHaveLength(3);
		expect(inputLines[0]).toBe("─".repeat(80));
		expect(inputLines[1]?.startsWith("  PROMPT  █Ask Nakata…")).toBe(true);

		const welcome = renderZenWelcome(
			[{ id: "12345678", seq: 9, title: "Zen test session" }],
			80,
			zen,
			"deepseek-v4",
			"/Users/macmini/Projects/svelka-work",
		).map(stripVTControlCharacters);
		expect(welcome.some((l) => l.startsWith("  NAKATA  Editorial Zen"))).toBe(true);
		expect(welcome.some((l) => l.startsWith("SESSIONS  #9  Zen test session"))).toBe(true);
	});

	test("016 Framed Studio Cards renders rounded card borders (╭─ USER, ╭─ TOOL, ╭─ NAKATA, ╭─ PROMPT) and welcome", () => {
		expect(themeNames()).toContain("studio");
		expect(themeNames()).not.toContain("studio-paper");
		expect(getTheme("studio-cards").name).toBe("studio");
		expect(getTheme("cards").name).toBe("studio");

		const studio = getTheme("studio");
		expect(studio.presentation).toBe("studio");
		expect(getTheme("studio-paper").name).toBe("ledger");

		const userLines = renderTranscriptRow(
			{ id: "u1", kind: "user", revision: 1, status: "complete", content: "Open studio cards" },
			80,
			studio,
		).map(stripVTControlCharacters);
		expect(userLines[0]?.startsWith("╭─ USER ")).toBe(true);
		expect(userLines[0]?.endsWith("╮")).toBe(true);
		expect(userLines.some((l) => l.startsWith("│ Open studio cards") && l.endsWith("│"))).toBe(true);
		expect(userLines[userLines.length - 1]).toBe(`╰${"─".repeat(78)}╯`);

		const asstLines = renderTranscriptRow(
			{ id: "a1", kind: "assistant", revision: 1, status: "complete", content: "Studio cards active." },
			80,
			studio,
		).map(stripVTControlCharacters);
		expect(asstLines[0]?.startsWith("╭─ NAKATA ")).toBe(true);
		expect(asstLines.some((l) => l.startsWith("│ Studio cards active.") && l.endsWith("│"))).toBe(true);
		expect(asstLines[asstLines.length - 1]).toBe(`╰${"─".repeat(78)}╯`);

		const toolLines = renderTimelineToolRow(
			{ id: "t1", kind: "tool", revision: 1, name: "Read", preview: "src/tui2/view.ts", status: "complete", content: "" },
			80,
			studio,
		).map(stripVTControlCharacters);
		expect(toolLines[0]?.startsWith("╭─ TOOL · Read ")).toBe(true);
		expect(toolLines[1]?.startsWith("│ ● Read src/tui2/view.ts")).toBe(true);
		expect(isToolCallLine(toolLines[1]!)).toBe(true);
		expect(toolLines[toolLines.length - 1]).toBe(`╰${"─".repeat(78)}╯`);

		const inputLines = renderInput("", 0, 80, studio).map(stripVTControlCharacters);
		expect(inputLines).toHaveLength(3);
		expect(inputLines[0]?.startsWith("╭─ PROMPT ")).toBe(true);
		expect(inputLines[1]?.startsWith("│ ❯ █Ask Nakata…")).toBe(true);
		expect(inputLines[2]).toBe(`╰${"─".repeat(78)}╯`);

		const welcome = renderStudioWelcome(
			[{ id: "12345678", seq: 7, title: "Studio test session" }],
			80,
			studio,
			"deepseek-v4",
			"/Users/macmini/Projects/svelka-work",
		).map(stripVTControlCharacters);
		expect(welcome[0]?.startsWith("╭─ ◆ NAKATA STUDIO ")).toBe(true);
		expect(welcome.some((l) => l.includes("#7  Studio test session"))).toBe(true);
		expect(welcome[welcome.length - 1]).toBe(`╰${"─".repeat(78)}╯`);
	});
});
