// Core modal/overlay panels: permission, question, wire inbox, btw/answer overlays,
// tabbed help panel, and unified/split git diff viewer.

import { formatHelpRow } from "../interactive-core/help-layout.ts";
import {
	ansiVisibleWidth,
	inlineMarkdown as mdInline,
	renderStreamedMarkdown,
	shouldRenderAsMarkdown,
} from "./markdown.ts";
import type { QuestionState } from "./question-state.ts";
import { computeHelpWindow } from "./shared/help-panel.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import {
	colorToAnsi,
	diffAddBg,
	diffAddFg,
	diffRemoveBg,
	type Theme,
} from "./shared/theme.ts";
import type { PermissionPrompt } from "./shared/types.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import {
	paintHelpRow,
	paintSelected,
	renderBorderBox,
	truncateAnsi,
} from "./view-chrome.ts";
import type {
	AnswerOverlayView,
	BtwOverlayView,
	DiffViewerView,
	HelpPanelView,
	WireInboxView,
} from "./view-state.ts";
import { wireMessageColors } from "./view-wire-dock.ts";

export function wrapPlainWords(text: string, width: number): string[] {
	if (width <= 0) return [];
	const indent = text.match(/^\s*/)?.[0] ?? "";
	const available = Math.max(1, width - indent.length);
	const rows: string[] = [];
	let row = "";
	for (const word of text.trim().split(/\s+/)) {
		if (!row || row.length + 1 + word.length <= available) {
			row += `${row ? " " : ""}${word}`;
		} else {
			rows.push(`${indent}${row}`);
			row = word;
		}
	}
	if (row) rows.push(`${indent}${row}`);
	return rows.length > 0 ? rows : [indent.slice(0, width)];
}

export function wrapShortcutColumns(line: string, width: number): string[] {
	const columns = line.trim().split(/\s{2,}/);
	if (columns.length !== 3 || width < 50) return wrapPlainWords(line, width);
	const leading = "  ";
	const firstWidth = 20;
	const secondWidth = 25;
	const thirdWidth = Math.max(1, width - leading.length - firstWidth - secondWidth);
	const cells = [
		wrapPlainWords(columns[0] ?? "", firstWidth),
		wrapPlainWords(columns[1] ?? "", secondWidth),
		wrapPlainWords(columns[2] ?? "", thirdWidth),
	];
	const rowCount = Math.max(...cells.map((cell) => cell.length));
	const rows: string[] = [];
	for (let row = 0; row < rowCount; row++) {
		const first = cells[0]?.[row] ?? "";
		const second = cells[1]?.[row] ?? "";
		const third = cells[2]?.[row] ?? "";
		rows.push(
			`${leading}${first.padEnd(firstWidth)}${second.padEnd(secondWidth)}${third}`.trimEnd(),
		);
	}
	return rows;
}

export function centerPickerWindow(
	total: number,
	selected: number,
	maxVisible: number,
): { start: number; end: number; sel: number } {
	const sel = Math.min(Math.max(0, selected), Math.max(0, total - 1));
	const visible = Math.max(1, Math.min(total, maxVisible));
	const start = Math.max(0, Math.min(sel - Math.floor(visible / 2), Math.max(0, total - visible)));
	const end = Math.min(total, start + visible);
	return { start, end, sel };
}

export function paintFullWidthBgLine(
	clippedAnsi: string,
	targetWidth: number,
	bgAnsi: string,
): string {
	const keepBg = clippedAnsi.split(RESET).join(`${RESET}${bgAnsi}`);
	const pad = " ".repeat(Math.max(0, targetWidth - ansiVisibleWidth(clippedAnsi)));
	return `${bgAnsi}${keepBg}${pad}${RESET}`;
}

export function renderBand(line: string, width: number, bgColor: string): string {
	const bg = colorToAnsi(bgColor, true);
	const innerWidth = Math.max(0, width - 2);
	const clipped = truncateAnsi(line, innerWidth);
	const keepBg = clipped.split(RESET).join(`${RESET}${bg}`);
	const pad = " ".repeat(Math.max(0, innerWidth - ansiVisibleWidth(clipped)));
	return `${bg} ${keepBg}${pad} ${RESET}`;
}

export function headAndTailWindow(lines: string[], limit: number): string[] {
	if (lines.length <= limit) return lines;
	if (limit <= 1) return [paint(`… ${lines.length} lines omitted; tail follows …`, "#888888")];
	const visible = Math.max(0, limit - 1);
	const head = Math.ceil(visible / 2);
	const tail = Math.floor(visible / 2);
	return [
		...lines.slice(0, head),
		paint(`… ${lines.length - visible} lines omitted; tail follows …`, "#888888"),
		...(tail > 0 ? lines.slice(-tail) : []),
	];
}

/** Format a tool permission input JSON payload, bounding overly large strings. */
export function formatPermissionDetail(input: unknown, maxChars = 128_000): string {
	let serialized: string;
	try {
		const json = JSON.stringify(input ?? {});
		serialized = json === undefined ? String(input) : json;
	} catch (error) {
		serialized = `[Unable to serialize input: ${error instanceof Error ? error.message : String(error)}]`;
	}
	if (serialized.length <= maxChars) return serialized;
	const side = Math.max(1, Math.floor(maxChars / 2));
	const omitted = serialized.length - side * 2;
	return `${serialized.slice(0, side)}\n… ${omitted.toLocaleString("en-US")} characters omitted; input tail follows …\n${serialized.slice(-side)}`;
}

/** Render a permission prompt overlay. */
export function renderPermission(
	p: PermissionPrompt,
	width: number,
	theme: Theme,
	selected = 0,
	height = Number.POSITIVE_INFINITY,
): string[] {
	const out: string[] = [];
	const rule = "─".repeat(Math.max(1, width));
	out.push(paint(rule, theme.permission));
	out.push(paintBold(`Permission required: ${p.toolName}`, theme.permission));
	const detailLines = p.detail
		.split("\n")
		.flatMap((detailLine) => wrapLine(paint(detailLine, theme.assistant), width));
	const fixedRows = 9;
	const detailBudget = Number.isFinite(height)
		? Math.max(1, Math.floor(height) - fixedRows)
		: detailLines.length;
	out.push(...headAndTailWindow(detailLines, detailBudget));
	out.push(paint(rule, theme.system));
	["Yes, allow once", "Yes, and don't ask again for this tool", "No, deny"].forEach(
		(label, index) => {
			const line = `${index === selected ? "❯ " : "  "}[${index + 1}] ${label}`;
			out.push(
				index === selected ? paintBold(line, theme.permission) : paint(line, theme.assistant),
			);
		},
	);
	out.push(paint(rule, theme.system));
	out.push(paint("↑/↓ or 1-3, Enter · y / a / n · Esc to deny", theme.system));
	out.push(paint(rule, theme.permission));
	return out;
}

/** Render an AskUserQuestion overlay. */
export function renderQuestion(
	state: QuestionState,
	width: number,
	theme: Theme,
	height = Number.POSITIVE_INFINITY,
): string[] {
	const q = state.prompt;
	const heading: string[] = [];
	heading.push(truncateAnsi(paintBold(q.header?.trim() || "Question", theme.question), width));
	heading.push(...wrapLine(mdInline(q.question, theme), width));
	heading.push(paint("─".repeat(Math.min(44, Math.max(1, width))), theme.system));
	if (Number.isFinite(height)) {
		const headingLimit = Math.max(3, Math.floor(height) - 4);
		if (heading.length > headingLimit) {
			heading.splice(headingLimit - 1, heading.length, paint("…", theme.system));
		}
	}
	if (state.reviewAnswer) {
		const out = [...heading, paintBold("Review your answer", theme.question)];
		for (const answer of state.reviewAnswer) {
			out.push(paint(`  ✓ ${answer}`, theme.question));
		}
		const escBg = colorToAnsi(theme.userBg, true);
		const escFg = colorToAnsi(theme.assistant, false);
		const enterBg = colorToAnsi(theme.toolOk, true);
		out.push("");
		out.push(`  ${escBg}${escFg} Esc ${RESET}  ${enterBg}\x1b[1m Enter ${RESET}`);
		return Number.isFinite(height) ? headAndTailWindow(out, Math.max(1, height)) : out;
	}
	const optionBlocks: string[][] = [];
	const selectedOptions = new Set(state.selected);
	q.options.forEach((opt, index) => {
		const checked = q.multiSelect ? ` ${selectedOptions.has(index) ? "[✓]" : "[ ]"}` : "";
		const description = opt.description ? ` · ${opt.description}` : "";
		const selected = index === state.index;
		const lead = `${selected ? "❯ " : "  "}${index + 1}.${checked} ${opt.label}`;
		const line = `${
			selected ? paintSelected(lead, true, theme) : paint(lead, theme.assistant)
		}${paint(description, theme.system)}`;
		optionBlocks.push(wrapLine(line, width));
	});
	if (q.allowFreeText !== false) {
		const freeIndex = q.options.length;
		const selected = state.index === freeIndex;
		const line = `${selected ? "❯ " : "  "}Type your own answer${state.freeText ? ` · ${state.freeText}` : ""}`;
		optionBlocks.push(
			wrapLine(selected ? paintSelected(line, true, theme) : paint(line, theme.assistant), width),
		);
	}
	const hint =
		q.allowFreeText === false
			? q.multiSelect
				? "↑/↓ move · Space toggle · Enter confirm · Esc cancel"
				: "↑/↓ move · Enter choose · Esc cancel"
			: q.multiSelect
				? "↑/↓ move · Space toggle · type custom · Enter confirm · Esc cancel"
				: "↑/↓ move · type custom · Enter choose · Esc cancel";
	let hintLines = wrapLine(paint(hint, theme.system), width);
	if (Number.isFinite(height)) {
		const panelHeight = Math.floor(height);
		if (hintLines.length > Math.max(1, panelHeight - 3)) {
			hintLines = wrapLine(
				paint(q.multiSelect ? "Space · Enter · Esc" : "Enter · Esc", theme.system),
				width,
			);
		}
		const headingLimit = Math.max(
			1,
			panelHeight - hintLines.length - (optionBlocks.length > 0 ? 1 : 0),
		);
		if (heading.length > headingLimit) {
			if (headingLimit === 1) heading.splice(0, heading.length, heading[1] ?? heading[0]!);
			else if (headingLimit === 2) heading.splice(2);
			else heading.splice(headingLimit - 1, heading.length, paint("…", theme.system));
		}
	}
	const optionLines = optionBlocks.flat();
	const selectedBlockIndex = Math.max(0, Math.min(state.index, optionBlocks.length - 1));
	const selectedStart = optionBlocks
		.slice(0, selectedBlockIndex)
		.reduce((sum, block) => sum + block.length, 0);
	const selectedLength = optionBlocks[selectedBlockIndex]?.length ?? 1;
	const baseLines = [...heading, ...optionLines, ...hintLines];
	let out = baseLines;
	if (Number.isFinite(height) && baseLines.length > height) {
		const bodyBudget = Math.max(1, Math.floor(height) - heading.length - hintLines.length);
		const markerBudget = bodyBudget >= 3 ? 2 : 0;
		const visibleBudget = Math.max(1, bodyBudget - markerBudget);
		const idealStart =
			selectedLength > visibleBudget
				? selectedStart
				: selectedStart - Math.floor((visibleBudget - selectedLength) / 2);
		const start = Math.max(
			0,
			Math.min(idealStart, Math.max(0, optionLines.length - visibleBudget)),
		);
		const end = Math.min(optionLines.length, start + visibleBudget);
		const windowed: string[] = [];
		if (markerBudget > 0 && start > 0) windowed.push(paint(`↑ ${start} more`, theme.system));
		windowed.push(...optionLines.slice(start, end));
		if (markerBudget > 0 && end < optionLines.length) {
			windowed.push(paint(`↓ ${optionLines.length - end} more`, theme.system));
		}
		out = [...heading, ...windowed, ...hintLines].slice(0, Math.floor(height));
	}
	const preview = q.options[state.index]?.preview;
	if (preview && (!Number.isFinite(height) || out.length < height)) {
		const previewLines = shouldRenderAsMarkdown(preview)
			? renderStreamedMarkdown(preview, theme, width - 6)
			: preview.split("\n").map((line) => paint(line, theme.system));
		const wrapped = previewLines.flatMap((line) => wrapLine(line, Math.max(1, width - 6)));
		const previewBox = [
			"",
			...renderBorderBox(wrapped, Math.max(4, width - 2), theme, {
				indent: 1,
				borderColor: theme.system,
			}),
		];
		const remaining = Number.isFinite(height) ? Math.max(0, height - out.length) : previewBox.length;
		out.push(...previewBox.slice(0, remaining));
	}
	return out;
}

/** Render the wire inbox panel (/wire inbox): buffered inbound messages. */
export function renderWireInbox(
	p: WireInboxView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const orange = wireMessageColors(theme.name === "light" ? "light" : "dark").accent;
	const out: string[] = [];
	out.push(paintBold("⚠ Wire Inbox", orange));
	out.push(paint("Incoming messages (visible without draining the queue).", theme.system));
	if (p.messages.length === 0) {
		out.push(paint("(empty)", theme.system));
		return out;
	}
	const visible = Math.max(4, height - 4);
	for (const m of p.messages.slice(-visible)) {
		const tag = paint(`[${m.kind}]`, orange);
		const from = paint(m.from.slice(0, 12), orange);
		const text = paint(m.text.slice(0, Math.max(10, width - 28)), theme.assistant);
		out.push(...wrapLine(`${tag} ${from} ${text}`, width));
	}
	out.push(paint("Esc/q close", theme.system));
	return out;
}

export function renderBtwOverlay(
	p: BtwOverlayView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const out = [
		paintBold("/btw", theme.header),
		paint(`Question: ${p.question}`, theme.system),
		"",
	];
	const body =
		p.status === "loading"
			? [paint("Answering side question…", theme.system)]
			: p.status === "error"
				? [paint(p.error ?? "No response received.", theme.toolError)]
				: renderStreamedMarkdown(p.response ?? "", theme, Math.max(20, width - 2)).flatMap(
						(line) => wrapLine(line, Math.max(20, width - 2)),
					);
	const visible = Math.max(1, height - 6);
	const maxScroll = Math.max(0, body.length - visible);
	const scroll = Math.max(0, Math.min(p.scroll, maxScroll));
	out.push(...body.slice(scroll, scroll + visible));
	out.push(paint("↑/↓ scroll · Esc close", theme.system));
	return out;
}

/** Full-width scrollable panel over the last normal model response (/answer). */
export function renderAnswerOverlay(
	p: AnswerOverlayView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const out = [paintBold("Model response", theme.header), ""];
	const body = renderStreamedMarkdown(p.text, theme, Math.max(20, width - 2)).flatMap((line) =>
		wrapLine(line, Math.max(20, width - 2)),
	);
	const visible = Math.max(1, height - 5);
	const maxScroll = Math.max(0, body.length - visible);
	const scroll = Math.max(0, Math.min(p.scroll, maxScroll));
	out.push(...body.slice(scroll, scroll + visible));
	out.push(paint("↑/↓ scroll · Esc close", theme.system));
	return out;
}

/** Render the help panel overlay (tabbed command browser). */
export function renderHelpPanel(
	p: HelpPanelView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
	const tabs = ["Help", ...p.data.sections.map((s) => s.label)];
	const tabLine = tabs
		.map((label, i) => paintBold(label, i === p.tab ? theme.header : theme.system))
		.join("  ");
	out.push(tabLine);
	out.push("");
	if (p.tab === 0) {
		for (const line of p.data.intro) {
			out.push(...wrapPlainWords(line, width).map((row) => paintBold(row, theme.assistant)));
		}
		out.push("");
		out.push(paintBold("Shortcuts", theme.header));
		for (const line of p.data.shortcuts) {
			out.push(...wrapShortcutColumns(line, width).map((row) => paint(row, theme.assistant)));
		}
	} else {
		const section = p.data.sections[p.tab - 1];
		if (!section || section.commands.length === 0) {
			out.push(paint("(none)", theme.system));
		} else {
			out.push("");
			const { start, end } = computeHelpWindow(height, section.commands.length, p.selected);
			if (start > 0) out.push(paint(`  ↑ ${start} more`, theme.system));
			for (let i = start; i < end; i++) {
				const c = section.commands[i]!;
				const selected = i === p.selected;
				for (const row of formatHelpRow(c, { width, selected })) {
					out.push(paintHelpRow(row, selected, theme, c.name));
				}
			}
			if (end < section.commands.length) {
				out.push(paint(`  ↓ ${section.commands.length - end} more`, theme.system));
			}
		}
	}
	out.push(paint("↑/↓ move · Tab or ←/→ switch · Esc close", theme.system));
	return out;
}

// ── Git diff full-screen viewer ────────────────────────────────────────────

const DIFF_SPLIT_MIN_WIDTH = 120;

interface DiffSplitRow {
	header?: string;
	ctx?: string;
	left?: string;
	right?: string;
}

function buildDiffSplitRows(lines: string[]): DiffSplitRow[] {
	const rows: DiffSplitRow[] = [];
	let rem: string[] = [];
	let add: string[] = [];
	const flush = (): void => {
		const n = Math.max(rem.length, add.length);
		for (let i = 0; i < n; i += 1) rows.push({ left: rem[i], right: add[i] });
		rem = [];
		add = [];
	};
	for (const line of lines) {
		if (
			/^@@ /.test(line) ||
			/^diff --git /.test(line) ||
			/^index [0-9a-f]/.test(line) ||
			/^--- /.test(line) ||
			/^\+\+\+ /.test(line)
		) {
			flush();
			rows.push({ header: line });
		} else if (line.startsWith("+")) {
			add.push(line.slice(1));
		} else if (line.startsWith("-")) {
			rem.push(line.slice(1));
		} else {
			flush();
			rows.push({ ctx: line.replace(/^ /, "") });
		}
	}
	flush();
	return rows;
}

function diffCell(text: string | undefined, col: number, fg: string, bg: string): string {
	const body = (text ?? "").replace(/\t/g, "  ");
	const clipped = truncateAnsi(paint(body, fg), col);
	if (!bg) return clipped + " ".repeat(Math.max(0, col - ansiVisibleWidth(clipped)));
	return paintFullWidthBgLine(clipped, col, bg);
}

function renderDiffSplitLines(lines: string[], width: number, theme: Theme): string[] {
	const rows = buildDiffSplitRows(lines);
	const sep = paint(" │ ", theme.system);
	const col = Math.max(1, Math.floor((width - 3) / 2));
	const addBg = colorToAnsi(diffAddBg(theme), true);
	const remBg = colorToAnsi(diffRemoveBg(theme), true);
	const out: string[] = [];
	for (const r of rows) {
		if (r.header !== undefined) {
			out.push(truncateAnsi(paint(r.header, theme.header), width));
		} else if (r.ctx !== undefined) {
			out.push(
				`${diffCell(r.ctx, col, theme.system, "")}${sep}${diffCell(r.ctx, col, theme.system, "")}`,
			);
		} else {
			const left = diffCell(r.left, col, theme.toolError, r.left !== undefined ? remBg : "");
			const right = diffCell(r.right, col, diffAddFg(theme), r.right !== undefined ? addBg : "");
			out.push(`${left}${sep}${right}`);
		}
	}
	return out;
}

export function diffViewerMaxScroll(diff: string, height: number, width = 80): number {
	const visibleRows = Math.max(1, height - 3);
	const total =
		width >= DIFF_SPLIT_MIN_WIDTH
			? buildDiffSplitRows(diff.split("\n")).length
			: diff.split("\n").length;
	return Math.max(0, total - visibleRows);
}

function renderDiffViewerSplit(
	p: DiffViewerView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
	const content = renderDiffSplitLines(p.diff.split("\n"), width, theme);
	const visibleRows = Math.max(1, height - 3);
	const maxScroll = Math.max(0, content.length - visibleRows);
	const scroll = Math.min(p.scroll, maxScroll);
	const header =
		content.length === 0
			? "(no diff)"
			: `${content.length} rows  ·  split  ·  j/k scroll  ·  gg top  ·  G bottom  ·  q/Esc close`;
	const scrollInfo = `${scroll + 1}-${Math.min(scroll + visibleRows, content.length)} / ${content.length}`;
	out.push(truncateAnsi(paintBold("git diff  ", theme.header) + paint(header, theme.system), width));
	out.push(...content.slice(scroll, scroll + visibleRows));
	out.push("");
	out.push(truncateAnsi(paint(scrollInfo, theme.system), width));
	return out;
}

export function renderDiffViewer(
	p: DiffViewerView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	if (width >= DIFF_SPLIT_MIN_WIDTH) return renderDiffViewerSplit(p, width, height, theme);
	const out: string[] = [];
	const lines = p.diff.split("\n");
	const visibleRows = Math.max(1, height - 3);
	const maxScroll = diffViewerMaxScroll(p.diff, height);
	const scroll = Math.min(p.scroll, maxScroll);
	const pad = String(Math.max(1, lines.length)).length;
	const header =
		lines.length === 0
			? "(no diff)"
			: `${lines.length} lines  ·  j/k scroll  ·  gg top  ·  G bottom  ·  q/Esc close`;
	const scrollInfo = `${scroll + 1}-${Math.min(scroll + visibleRows, lines.length)} / ${lines.length}`;
	out.push(truncateAnsi(paintBold("git diff  ", theme.header) + paint(header, theme.system), width));
	const visible = lines.slice(scroll, scroll + visibleRows);
	let lineNoStart = scroll + 1;
	for (const line of visible) {
		const lineNo = String(lineNoStart).padStart(pad);
		lineNoStart++;
		let color: string | undefined = theme.system;
		let bg = "";
		if (/^@@ /.test(line)) color = theme.header;
		else if (
			/^--- /.test(line) ||
			/^\+\+\+ /.test(line) ||
			/^diff --git /.test(line) ||
			/^index [0-9a-f]+/.test(line)
		) {
			color = theme.system;
		} else if (/^\+/.test(line)) {
			color = diffAddFg(theme);
			bg = colorToAnsi(diffAddBg(theme), true);
		} else if (/^-/.test(line)) {
			color = theme.toolError;
			bg = colorToAnsi(diffRemoveBg(theme), true);
		}
		const text = `${lineNo} ${line.replace(/\t/g, "  ")}`;
		const clipped = truncateAnsi(paint(text, color), width);
		out.push(bg ? paintFullWidthBgLine(clipped, width, bg) : clipped);
	}
	out.push("");
	out.push(truncateAnsi(paint(scrollInfo, theme.system), width));
	return out;
}
