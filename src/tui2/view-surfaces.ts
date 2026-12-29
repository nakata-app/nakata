/**
 * Surface bands, ledger/studio/zen frame wrappers, canvas background painting,
 * composer input, status bar, and footer chrome for TUI2.
 */

import { homedir } from "node:os";
import { stringWidth } from "../termio/stringWidth.ts";
import { ansiVisibleWidth, renderStreamedMarkdown } from "./markdown.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import { colorToAnsi, type Theme } from "./shared/theme.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { sparkleLines, ultraComposerBackground } from "./sparkle.ts";
import { evaBar, pikachuHpBar, progressBar } from "./view-bars.ts";
import { fitAnsi, truncateAnsi } from "./view-chrome.ts";
import type { TurnSummary, ViewState } from "./view-state.ts";

const MODEL_STATUS_COLOR = "rgb(235,218,155)";
const COMPOSER_SPARKLE = [230, 167, 90] as const;
const TIP_PREFIX = "Tip: ";

/** Compact duration suffix for a completed op (e.g. "1.2s"), empty when tiny. */
export function durationSuffix(durationMs: number | undefined): string {
	if (!durationMs || durationMs < 100) return "";
	if (durationMs < 1000) return `${durationMs}ms`;
	return `${(durationMs / 1000).toFixed(1)}s`;
}

function compactTokens(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

/** Paint user/composer rows as full-width background strips. */
export function bandLines(
	lines: string[],
	width: number,
	theme: Theme,
	background = theme.userBg,
	// Optional left accent bar. On very dark themes the user band barely differs
	// from the terminal background, so a message can read as 'merged' with the
	// tool rows around it. A solid full-height accent bar on the left edge makes
	// every user message pop, independent of how subtle the band is.
	leftAccent = false,
): string[] {
	const band = colorToAnsi(background, true);
	const railColor = theme.userRail ?? (theme.presentation === "graphite" ? "ansi:yellow" : theme.header);
	const accent = leftAccent
		? theme.presentation === "ledger"
			? `${band}${colorToAnsi(railColor)}▌${RESET}`
			: `${colorToAnsi(railColor)}▌${RESET}`
		: "";
	const accentCols = leftAccent ? 1 : 0;
	return lines.map((l) => {
		const visible = ansiVisibleWidth(l);
		// Pad to the full width: the frame writer emits each line with its own
		// cursorPosition (no newline join), so a full-width line cannot wrap and
		// push the next row down. The old width-1 gap left a visible empty cell
		// on the right edge of every band.
		const keepBand = l.split(RESET).join(`${RESET}${band}`).split("\x1b[49m").join(`\x1b[49m${band}`);
		const pad = " ".repeat(Math.max(0, width - visible - accentCols));
		return `${accent}${band}${keepBand}${pad}${RESET}`;
	});
}

/** Paint a vertical surface band with an optional 1-col left rail glyph and uniform bg. */
export function ledgerSurfaceLines(
	lines: string[],
	width: number,
	theme: Theme,
	background: string,
	railChar: string,
	railColor: string | undefined,
	innerPad = 1,
): string[] {
	const safeWidth = Math.max(1, width);
	const band = colorToAnsi(background, true);
	const railPrefix = railChar
		? `${railColor ? colorToAnsi(railColor) : ""}${railChar}\x1b[39m`
		: "";
	const prefixCols = (railChar ? 1 : 0) + innerPad;
	const prefix = `${band}${railPrefix}${" ".repeat(innerPad)}`;
	return lines.map((l) => {
		const keepBand = l.split(RESET).join(`${RESET}${band}`).split("\x1b[49m").join(`\x1b[49m${band}`);
		const rawRow = `${prefix}${keepBand}`;
		const visible = prefixCols + ansiVisibleWidth(l);
		if (visible > safeWidth) return `${truncateAnsi(rawRow, safeWidth)}${RESET}`;
		return `${rawRow}${" ".repeat(safeWidth - visible)}${RESET}`;
	});
}

/** Terminal display width (wide CJK/emoji glyphs count as 2 cells) with
 *  ANSI/OSC codes ignored, so card borders stay aligned. */
function displayWidth(s: string): number {
	return stringWidth(s);
}

/** Wrap lines in a rounded 016 Studio card (`╭─ TOOL ─╮ … ╰──╯`) painted over
 *  `bodyBg`, matching the framed cards used by the Studio welcome screen. */
export function studioCardLines(
	lines: string[],
	width: number,
	theme: Theme,
	bodyBg: string,
	titleText: string,
	titleColor: string | undefined,
	borderColor: string | undefined,
): string[] {
	const safeWidth = Math.max(1, width);
	const bg = colorToAnsi(bodyBg, true);
	const border = borderColor ?? theme.markdown.border;
	if (safeWidth < 8) return lines.map((l) => truncateAnsi(l, safeWidth));
	const inner = Math.max(1, safeWidth - 4);
	const label = truncateAnsi(titleText, Math.max(1, inner - 2));
	const dashCount = Math.max(1, safeWidth - ansiVisibleWidth(label) - 5);
	const top = `${bg}${paint("╭─ ", border)}${paintBold(label, titleColor ?? border)}${paint(` ${"─".repeat(dashCount)}╮`, border)}${RESET}`;
	const bottom = `${bg}${paint(`╰${"─".repeat(Math.max(0, safeWidth - 2))}╯`, border)}${RESET}`;
	const body = lines.map((line) => {
		const clipped = truncateAnsi(line, inner);
		const vis = Math.min(inner, displayWidth(clipped));
		const pad = " ".repeat(Math.max(0, inner - vis));
		const keepBg = clipped.split(RESET).join(`${RESET}${bg}`).split("\x1b[49m").join(`\x1b[49m${bg}`);
		return `${bg}${paint("│", border)} ${keepBg}${pad} ${paint("│", border)}${RESET}`;
	});
	return [top, ...body, bottom];
}

/** Format lines with a fixed 10-col right-aligned typographic margin label
 *  (`YOU`, `TOOL`, `NAKATA`) for 017 Editorial Zen. */
export function zenMarginLines(
	lines: string[],
	width: number,
	theme: Theme,
	labelText: string,
	labelColor: string | undefined,
): string[] {
	const safeWidth = Math.max(1, width);
	const bgColor = theme.screenBg ?? theme.userBg;
	const band = colorToAnsi(bgColor, true);
	const useWideMargin = safeWidth >= 48;
	const marginCols = useWideMargin ? 10 : Math.min(safeWidth, labelText.length + 1);
	const firstPrefixPlainPad = useWideMargin ? " ".repeat(Math.max(0, 8 - labelText.length)) : "";
	const trailingSpace = useWideMargin ? "  " : " ";
	const paintedLabel = labelColor ? paintBold(labelText, labelColor) : labelText;
	const firstPrefix = `${band}${firstPrefixPlainPad}${paintedLabel}${trailingSpace}`;
	const restPrefix = `${band}${" ".repeat(marginCols)}`;

	return lines.map((l, idx) => {
		const prefix = idx === 0 ? firstPrefix : restPrefix;
		const keepBand = l.split(RESET).join(`${RESET}${band}`).split("\x1b[49m").join(`\x1b[49m${band}`);
		const rawRow = `${prefix}${keepBand}`;
		const visible = marginCols + ansiVisibleWidth(l);
		if (visible > safeWidth) return `${truncateAnsi(rawRow, safeWidth)}${RESET}`;
		return `${rawRow}${" ".repeat(safeWidth - visible)}${RESET}`;
	});
}

function applySgrBgState(paramsText: string, activeBg: boolean): boolean {
	if (paramsText === "") return false;
	const parts = paramsText.split(";");
	let i = 0;
	let bg = activeBg;
	while (i < parts.length) {
		const code = Number(parts[i] || "0");
		if (code === 0 || code === 49) {
			bg = false;
			i += 1;
		} else if (code === 48) {
			const kind = Number(parts[i + 1] ?? "");
			bg = true;
			i += kind === 2 ? 5 : kind === 5 ? 3 : 2;
		} else if (code === 38) {
			const kind = Number(parts[i + 1] ?? "");
			i += kind === 2 ? 5 : kind === 5 ? 3 : 2;
		} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
			bg = true;
			i += 1;
		} else {
			i += 1;
		}
	}
	return bg;
}

/** Fill the entire viewport canvas with `theme.screenBg` while preserving
 *  any inner band/surface/pill/diff background colors already applied. */
export function paintScreenCanvas(lines: string[], width: number, screenBg: string): string[] {
	const canvasBg = colorToAnsi(screenBg, true);
	const safeWidth = Math.max(1, width);
	if (!canvasBg) return lines;
	return lines.map((line) => {
		let out = "";
		let activeBg = false;
		let canvasActive = false;
		let i = 0;
		while (i < line.length) {
			if (line[i] === "\x1b") {
				if (line[i + 1] === "]") {
					let j = i + 2;
					while (j < line.length) {
						if (line[j] === "\x07") {
							j += 1;
							break;
						}
						if (line[j] === "\x1b" && line[j + 1] === "\\") {
							j += 2;
							break;
						}
						j += 1;
					}
					out += line.slice(i, j);
					i = j;
					continue;
				}
				if (line[i + 1] === "[") {
					let j = i + 2;
					while (j < line.length) {
						const ch = line.charCodeAt(j);
						if (ch >= 0x40 && ch <= 0x7e) {
							const finalByte = line[j]!;
							const params = line.slice(i + 2, j);
							out += line.slice(i, j + 1);
							if (finalByte === "m") {
								activeBg = applySgrBgState(params, activeBg);
								canvasActive = false;
							}
							j += 1;
							break;
						}
						j += 1;
					}
					i = j;
					continue;
				}
			}
			if (!activeBg && !canvasActive) {
				out += canvasBg;
				canvasActive = true;
			}
			out += line[i]!;
			i += 1;
		}
		const visible = ansiVisibleWidth(line);
		const padCols = Math.max(0, safeWidth - visible);
		if (padCols > 0) {
			if (!activeBg && !canvasActive) {
				out += canvasBg;
				canvasActive = true;
			}
			out += " ".repeat(padCols);
		}
		if ((canvasActive || activeBg || padCols > 0) && !out.endsWith(RESET)) {
			out += RESET;
		}
		return out;
	});
}

/** Re-anchor a collapsed-paste chip's [start,end) span after an edit. */
export function shiftPasteChip<T extends { start: number; end: number }>(
	chip: T | null,
	editStart: number,
	editEnd: number,
	insertedLen: number,
): T | null {
	if (!chip) return null;
	if (editEnd <= chip.start) {
		const delta = insertedLen - (editEnd - editStart);
		return { ...chip, start: chip.start + delta, end: chip.end + delta };
	}
	if (editStart >= chip.end) return chip;
	return null;
}

/** Re-anchor every chip after an edit; chips the edit overlaps are dropped. */
export function shiftPasteChips<T extends { start: number; end: number }>(
	chips: T[],
	editStart: number,
	editEnd: number,
	insertedLen: number,
): T[] {
	const out: T[] = [];
	for (const chip of chips) {
		const shifted = shiftPasteChip(chip, editStart, editEnd, insertedLen);
		if (shifted) out.push(shifted);
	}
	return out;
}

/** Decide whether a paste collapses to a one-line chip (large pastes only). */
export function decidePasteChip(
	ins: string,
	insStart: number,
	index: number,
): { start: number; end: number; label: string } | null {
	const lineCount = ins.includes("\n") ? ins.split("\n").length : 1;
	if (lineCount < 4 && ins.length < 200) return null;
	const suffix =
		lineCount > 1 ? `+${lineCount - 1} lines` : `+${ins.length} chars`;
	return {
		start: insStart,
		end: insStart + ins.length,
		label: `[Pasted text #${index} ${suffix}]`,
	};
}

/** Paint a segment, inverting the part covered by a text selection. */
function paintSegment(
	text: string,
	segStart: number,
	segEnd: number,
	selection: { start: number; end: number } | null | undefined,
	color: string | undefined,
): string {
	if (!selection || selection.start >= selection.end) return paint(text, color);
	const overlapStart = Math.max(segStart, selection.start);
	const overlapEnd = Math.min(segEnd, selection.end);
	if (overlapStart >= overlapEnd) return paint(text, color);
	const localStart = overlapStart - segStart;
	const localEnd = overlapEnd - segStart;
	const before = text.slice(0, localStart);
	const sel = text.slice(localStart, localEnd);
	const after = text.slice(localEnd);
	const fg = color ? colorToAnsi(color) : "";
	return `${paint(before, color)}\x1b[7m${fg}${sel}\x1b[0m${paint(after, color)}`;
}

/** Render the input line with a visible cursor marker. */
export function renderInput(
	input: string,
	cursor: number,
	width: number,
	theme: Theme,
	chips: Array<{ start: number; end: number; label: string }> = [],
	permissionMode = "default",
	selection?: { start: number; end: number } | null,
	animationTimeMs = 0,
	isUltra = false,
	composerTarget?: string,
): string[] {
	const isLedger = theme.presentation === "ledger";
	const isZen = theme.presentation === "zen";
	const isStudio = theme.presentation === "studio";
	const defaultComposerBg = (isLedger || isZen || isStudio) ? (theme.surfaceBg ?? theme.userBg) : theme.userBg;
	const composerBg =
		permissionMode === "acceptEdits"
			? "rgb(70,26,30)"
			: permissionMode === "plan"
				? "rgb(24,45,72)"
				: permissionMode === "autoMode"
					? "rgb(24,58,35)"
					: permissionMode === "bypassPermissions" || permissionMode === "dontAsk"
						// Neutral grey band, matching the grey bypass badge (the amber->grey
						// move). Must stay distinct from acceptEdits' red band so each mode
						// recolors to its own composer band.
						? "rgb(64,54,20)"
						: isUltra ? ultraComposerBackground(animationTimeMs) : defaultComposerBg;
	const inputColor = theme.assistant;
	const renderComposer = (lines: string[]) => {
		const normalized =
			(isLedger || isZen) && !isUltra && lines.length >= 2 && lines[0] === ""
				? [paint("─".repeat(Math.max(1, width)), theme.hairline ?? theme.markdown.border), ...lines.slice(1)]
				: lines;
		const band = bandLines(normalized, width, theme, composerBg);
		return isUltra ? sparkleLines(band, width, animationTimeMs, COMPOSER_SPARKLE, composerBg, true) : band;
	};
	const clamped = Math.max(0, Math.min(cursor, input.length));
	if (input.length === 0) {
		const destination = composerTarget?.trim() || "Nakata";
		const placeholder = `${paint("█", theme.prompt)}${paint(`Ask ${destination}…`, theme.system)}`;
		let middleRow = placeholder;
		if (isStudio && !isUltra) {
			const accent = theme.userRail ?? theme.header;
			const innerW = Math.max(1, width - 4);
			const lead = `${paintBold("❯ ", accent)}${placeholder}`;
			const hintText = width >= 64 ? "enter send · /theme · shift+tab mode" : width >= 44 ? "enter send · /help" : "";
			let rowContent = lead;
			if (hintText && ansiVisibleWidth(lead) + hintText.length + 2 <= innerW) {
				const gap = Math.max(2, innerW - ansiVisibleWidth(lead) - hintText.length);
				rowContent = `${lead}${" ".repeat(gap)}${paint(hintText, theme.composerHint ?? theme.system)}`;
			}
			return studioCardLines(
				[rowContent],
				width,
				theme,
				composerBg,
				"PROMPT",
				accent,
				theme.hairline ?? theme.markdown.border,
			);
		}
		if (isZen && !isUltra) {
			const accent = theme.userRail ?? theme.header;
			const prefix = width >= 48 ? `  ${paintBold("PROMPT", accent)}  ` : `${paintBold("›", accent)} `;
			const lead = `${prefix}${placeholder}`;
			if (width >= 56) {
				const hintText = width >= 76 ? "enter send · /help · shift+tab mode" : "enter · /help";
				const gap = Math.max(2, width - ansiVisibleWidth(lead) - hintText.length);
				if (ansiVisibleWidth(lead) + gap + hintText.length <= width) {
					middleRow = `${lead}${" ".repeat(gap)}${paint(hintText, theme.composerHint ?? theme.system)}`;
				} else {
					middleRow = lead;
				}
			} else {
				middleRow = truncateAnsi(lead, Math.max(1, width));
			}
			return renderComposer(["", middleRow, ""]);
		}
		if (isLedger && !isUltra && width >= 56) {
			const hintText = width >= 76 ? "enter send · /help · shift+tab mode" : "enter send · /help";
			const gap = Math.max(2, width - ansiVisibleWidth(placeholder) - hintText.length);
			if (ansiVisibleWidth(placeholder) + gap + hintText.length <= width) {
				middleRow = `${placeholder}${" ".repeat(gap)}${paint(hintText, theme.composerHint ?? theme.system)}`;
			}
		}
		// Keep the historical three-row composer: the placeholder sits at the
		// paragraph (left) edge in the middle row so it aligns with typed input,
		// while the surrounding blank rows keep the box vertically balanced.
		return renderComposer(["", middleRow, ""]);
	}
	const collapsible = chips.filter((c) => clamped <= c.start || clamped >= c.end);
	let line = "";
	let pos = 0;
	let cursorPlaced = false;
	for (const chip of collapsible) {
		const before = input.slice(pos, chip.start);
		if (!cursorPlaced && clamped >= pos && clamped <= chip.start) {
			const cut = clamped - pos;
			line += `${paintSegment(before.slice(0, cut), pos, pos + cut, selection, inputColor)}${paint("█", theme.prompt)}${paintSegment(before.slice(cut), pos + cut, chip.start, selection, inputColor)}`;
			cursorPlaced = true;
		} else {
			line += paintSegment(before, pos, chip.start, selection, inputColor);
		}
		line += paintSegment(chip.label, chip.start, chip.end, selection, theme.system);
		pos = chip.end;
	}
	const tail = input.slice(pos);
	if (!cursorPlaced) {
		const cut = clamped - pos;
		line += `${paintSegment(tail.slice(0, cut), pos, pos + cut, selection, inputColor)}${paint("█", theme.prompt)}${paintSegment(tail.slice(cut), pos + cut, input.length, selection, inputColor)}`;
	} else {
		line += paintSegment(tail, pos, input.length, selection, inputColor);
	}
	// Wrap to the terminal width so a long input flows onto following lines.
	// Keep the leading/trailing blank rows so the box does not shrink when
	// cleared and stays vertically balanced.
	if (isStudio && !isUltra) {
		const accent = theme.userRail ?? theme.header;
		const innerW = Math.max(1, width - 4);
		const wrapped = wrapLine(`${paintBold("❯ ", accent)}${line}`, innerW);
		return studioCardLines(
			wrapped,
			width,
			theme,
			composerBg,
			"PROMPT",
			accent,
			theme.hairline ?? theme.markdown.border,
		);
	}
	if (isZen) {
		const accent = theme.userRail ?? theme.header;
		const zenCols = width >= 48 ? 10 : 0;
		const wrapped = wrapLine(line, Math.max(1, width - zenCols));
		const body = zenCols > 0
			? wrapped.map((wLine, idx) =>
					idx === 0 ? `  ${paintBold("PROMPT", accent)}  ${wLine}` : `${" ".repeat(zenCols)}${wLine}`,
				)
			: wrapped;
		return renderComposer(["", ...body, ""]);
	}
	return renderComposer(["", ...wrapLine(line, Math.max(1, width)), ""]);
}

/** Push-to-talk recording indicator: a pulsing dot above the composer. */
export function renderPttIndicator(
	pttActive: boolean,
	width: number,
	theme: Theme,
	transcribing = false,
	enabled = false,
): string[] {
	if (!pttActive && !transcribing && !enabled) return [];
	if (transcribing) return wrapLine(paint("Transcribing audio… · Esc: cancel", theme.system), width);
	if (!pttActive) return wrapLine(paint("Voice on · Space: start/stop when input is empty · /voice off", theme.system), width);
	return wrapLine(
		`${paintBold("● recording…", theme.toolRunning)}${paint(" (Space: stop, Esc: cancel)", theme.system)}`,
		width,
	);
}

function permissionModeBadge(mode?: string): { label: string; color?: string } {
	if (mode === "plan") return { label: "/plan mode", color: "rgb(108,150,224)" };
	if (mode === "autoMode") return { label: "⏵⏵ auto mode", color: "rgb(120,225,120)" };
	if (mode === "acceptEdits") return { label: "⏵⏵ accept edits", color: "rgb(235,75,75)" };
	if (mode === "bypassPermissions" || mode === "dontAsk") {
		return { label: "⏵⏵ bypass permissions", color: "rgb(150,150,150)" };
	}
	return { label: "shift+tab mode" };
}

/** Compact shell bar: permission state left, model/context right. */
export function renderStatusBar(
	state: Pick<ViewState, "modelName"> &
		Partial<
			Pick<
				ViewState,
				| "busy"
				| "busyElapsedMs"
				| "themeName"
				| "permissionMode"
				| "contextTokens"
				| "contextLimit"
				| "effort"
				| "cwd"
				| "bgShells"
				| "activeScheduleBadge"
				| "scheduleGlyphBlink"
				| "needsYou"
				| "customStatus"
				| "wireStatus"
				| "rotatingTip"
				| "copyHint"
				| "todoProgress"
				| "composerTarget"
			>
		>,
	width: number,
	theme: Theme,
): string[] {
	const home = homedir();
	const cwd = state.cwd ?? home;
	const shortCwd = cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~/${cwd.slice(home.length + 1)}` : cwd;
	const badge = permissionModeBadge(state.permissionMode);
	// NERV HUD profili: sol başa NERV — MAGI etiketi ekle, permission badge'i koru.
	const eva = theme.presentation === "eva";
	const pika = theme.presentation === "pikachu";
	let leftRaw = eva ? `NERV MAGI · ${badge.label}` : pika ? `PIKA VOLT · ${badge.label}` : badge.label;
	if (state.composerTarget?.trim()) {
		const target = state.composerTarget.replace(/^ChatGPT Peer\s*/i, "Peer ").trim();
		leftRaw += ` · → ${target}`;
	}
	// Todo progress (x/y): answers "how much is left" without opening the
	// transcript; only shown once the model has actually written todos.
	if (state.todoProgress && state.todoProgress.total > 0) {
		leftRaw += ` · ✓${state.todoProgress.done}/${state.todoProgress.total} todos`;
	}
	// Background shell count (TUI1 parity): shows how many detached Bash
	// processes are still running, so a long job is not mistaken for idle.
	const shells = state.bgShells ?? 0;
	const schedBadge = state.activeScheduleBadge?.trim();
	if (schedBadge) {
		// Schedule active: the badge text stays readable; the ⏱ glyph
		// bright/dim pulse marks the session as timer-waiting, not idle.
		const glyph = state.scheduleGlyphBlink ? "·" : "⏱";
		leftRaw += ` · ${glyph} ${schedBadge}`;
	}
	const needsYou = Math.max(0, state.needsYou ?? 0);
	if (needsYou > 0) leftRaw += ` · Needs You (${needsYou})`;
	const custom = state.customStatus?.trim();
	const modelEffort = `${state.modelName} ›${state.effort ?? "medium"}`;
	let contextRaw = "";
	if (
		state.contextTokens !== undefined &&
		state.contextLimit !== undefined &&
		state.contextLimit > 0
	) {
		const pct = Math.min(100, Math.round((state.contextTokens / state.contextLimit) * 100));
		contextRaw = eva
			? ` · SYNC ${progressBar(pct)} ${pct}%`
			: ` · ${progressBar(pct)} ${pct}% (${compactTokens(state.contextTokens)} tok)`;
	}
	const contextPct =
		state.contextTokens !== undefined && state.contextLimit && state.contextLimit > 0
			? (state.contextTokens / state.contextLimit) * 100
			: 0;
	const available = Math.max(1, width);
	const fits = (left: string, right: string): boolean =>
		ansiVisibleWidth(left) + ansiVisibleWidth(right) + (left && right ? 1 : 0) <= available;
	let rightRaw = modelEffort;
	const withContext = `${modelEffort}${contextRaw}`;
	const withCwdAndContext = `${modelEffort} · ${shortCwd}${contextRaw}`;
	const withCwd = `${modelEffort} · ${shortCwd}`;
	const hint = state.copyHint?.trim();
	if (hint) {
		const maxHintLen = Math.max(32, available - ansiVisibleWidth(leftRaw) - ansiVisibleWidth(modelEffort) - 6);
		const displayHint = hint.length > maxHintLen ? `${hint.slice(0, Math.max(16, maxHintLen - 1))}…` : hint;
		if (fits(leftRaw, `${withCwdAndContext} · ${displayHint}`)) {
			rightRaw = `${withCwdAndContext} · ${displayHint}`;
		} else if (fits(leftRaw, `${withContext} · ${displayHint}`)) {
			rightRaw = `${withContext} · ${displayHint}`;
		} else if (fits(leftRaw, `${withCwd} · ${displayHint}`)) {
			rightRaw = `${withCwd} · ${displayHint}`;
		} else if (fits(leftRaw, `${modelEffort} · ${displayHint}`)) {
			rightRaw = `${modelEffort} · ${displayHint}`;
		} else if (fits(leftRaw, displayHint)) {
			rightRaw = displayHint;
		}
	} else {
		// Preserve the full operational state when it fits. On narrow terminals,
		// model and permission remain; cwd, context detail, and custom text yield.
		if (fits(leftRaw, withCwdAndContext)) rightRaw = withCwdAndContext;
		else if (fits(leftRaw, withContext)) rightRaw = withContext;
		else if (fits(leftRaw, withCwd)) rightRaw = withCwd;
	}
	// Wire reachability glyph: ⚠ (start failed — the silent-failure case),
	// ● N (listening, N buffered), ● (listening), ○ (off). Shares the left
	// block's color; the glyph alone carries the state so no per-segment paint
	// is needed and the fits() guard keeps narrow terminals aligned.
	const wireSeg = state.wireStatus
		? state.wireStatus.error
			? " · wire ⚠"
			: state.wireStatus.on
				? state.wireStatus.queued > 0
					? ` · wire ● ${state.wireStatus.queued}`
					: " · wire ●"
				: " · wire ○"
		: "";
	if (theme.presentation === "ledger" || theme.presentation === "zen" || theme.presentation === "studio") {
		return [
			renderLedgerStatusLine({
				available,
				theme,
				badge,
				composerTarget: state.composerTarget,
				todoProgress: state.todoProgress,
				schedBadge,
				scheduleGlyphBlink: state.scheduleGlyphBlink,
				needsYou,
				wireStatus: state.wireStatus,
				shells,
				custom,
				modelEffort,
				shortCwd,
				contextPct,
				contextTokens: state.contextTokens,
				contextLimit: state.contextLimit,
				copyHint: state.copyHint,
			}),
		];
	}
	for (const extra of [
		wireSeg,
		shells > 0 ? ` · ${shells} shell${shells > 1 ? "s" : ""}` : "",
		custom ? ` · ${custom.slice(0, 40)}` : "",
	]) {
		if (extra && fits(`${leftRaw}${extra}`, rightRaw)) leftRaw += extra;
	}
	// NERV HUD profili: NERV — MAGI etiketi amber, permission badge kendi renginde.
	const left = eva
		? `${paintBold("NERV — MAGI", theme.header)}${paintBold(` · ${badge.label}`, badge.color ?? theme.header)}`
		: pika
			? `${paintBold("PIKA VOLT", theme.header)}${paintBold(` · ${badge.label}`, badge.color ?? theme.header)}`
			: paintBold(leftRaw, badge.color ?? theme.header);
	const gap = " ".repeat(
		Math.max(0, available - ansiVisibleWidth(left) - ansiVisibleWidth(rightRaw)),
	);
	const line = `${left}${gap}${paint(rightRaw, MODEL_STATUS_COLOR)}`;
	// Completion verdict/copy hints are intentionally one compact right-side
	// detail; fitAnsi is the final ANSI-safe width guard for every terminal.
	const lines = [fitAnsi(line, available)];
	// NERV HUD: a wide anonymous sync gauge on its own row, demo-style (no pilot
	// names). Only when context is known, so the bar has a real value to show.
	if (eva && state.contextTokens !== undefined && state.contextLimit && state.contextLimit > 0) {
		// Reserve room for the trailing " 70.0%" readout so the gauge never clips.
		lines.push(fitAnsi(`  ${evaBar(contextPct, Math.max(4, width - 10), theme)}`, available));
	}
	// PIKACHU VOLT: context remaining reads as HP. Full context means full HP.
	if (pika && state.contextTokens !== undefined && state.contextLimit && state.contextLimit > 0) {
		lines.push(fitAnsi(`  ${pikachuHpBar(100 - contextPct, Math.max(4, width - 14), theme)}`, available));
	}
	return lines;
}

/** Segmented pill status bar for 013 Precision Ledger. */
function renderLedgerStatusLine(opts: {
	available: number;
	theme: Theme;
	badge: { label: string; color?: string };
	composerTarget?: string;
	todoProgress?: ViewState["todoProgress"];
	schedBadge?: string;
	scheduleGlyphBlink?: boolean;
	needsYou: number;
	wireStatus?: ViewState["wireStatus"];
	shells: number;
	custom?: string;
	modelEffort: string;
	shortCwd: string;
	contextPct: number;
	contextTokens?: number;
	contextLimit?: number;
	copyHint?: string;
}): string {
	const {
		available,
		theme,
		badge,
		composerTarget,
		todoProgress,
		schedBadge,
		scheduleGlyphBlink,
		needsYou,
		wireStatus,
		shells,
		custom,
		modelEffort,
		shortCwd,
		contextPct,
		contextTokens,
		contextLimit,
		copyHint,
	} = opts;
	const footerBg = theme.footerBg ?? theme.recessedBg ?? theme.userBg;
	const pillBg = theme.pillBg ?? theme.userBg;
	const footerBgAnsi = colorToAnsi(footerBg, true);
	const pillBgAnsi = colorToAnsi(pillBg, true);
	const accent = theme.userRail ?? theme.header;
	const muted = theme.composerHint ?? theme.system;
	const pillPad = available >= 36 ? " " : "";
	const pill = (text: string, fg?: string, bold = false): string =>
		`${pillBgAnsi}${bold ? "\x1b[1m" : ""}${fg ? colorToAnsi(fg) : ""}${pillPad}${text}${pillPad}${RESET}${footerBgAnsi}`;
	const joinSep = `${footerBgAnsi} `;

	const leftPills: string[] = [pill(badge.label, badge.color ?? accent, true)];
	if (composerTarget?.trim()) {
		const target = composerTarget.replace(/^ChatGPT Peer\s*/i, "Peer ").trim();
		leftPills.push(pill(`→ ${target}`, theme.toolRunning));
	}
	if (todoProgress && todoProgress.total > 0) {
		leftPills.push(pill(`✓${todoProgress.done}/${todoProgress.total} todos`, theme.toolOk));
	}
	if (schedBadge) {
		const glyph = scheduleGlyphBlink ? "·" : "⏱";
		leftPills.push(pill(`${glyph} ${schedBadge}`, theme.toolRunning));
	}
	if (needsYou > 0) {
		leftPills.push(pill(`Needs You (${needsYou})`, theme.toolError, true));
	}

	const modelPill = pill(modelEffort, MODEL_STATUS_COLOR);
	const roundedPct = Math.min(100, Math.round(contextPct));
	const ctxColor = roundedPct >= 85 ? theme.toolError : roundedPct >= 60 ? accent : theme.toolTarget;
	const ctxPill =
		contextTokens !== undefined && contextLimit !== undefined && contextLimit > 0
			? pill(`${progressBar(roundedPct)} ${roundedPct}% (${compactTokens(contextTokens)} tok)`, ctxColor)
			: "";
	const cwdPill = pill(shortCwd, theme.toolTarget ?? muted);

	const fitPair = (lPills: string[], rPills: string[]): boolean => {
		const lw = ansiVisibleWidth(lPills.join(joinSep));
		const rw = ansiVisibleWidth(rPills.join(joinSep));
		return lw + rw + (lw > 0 && rw > 0 ? 1 : 0) <= available;
	};

	let rightPills: string[] = [modelPill];
	const hint = copyHint?.trim();
	if (hint) {
		const maxHintLen = Math.max(24, available - ansiVisibleWidth(leftPills.join(joinSep)) - ansiVisibleWidth(modelPill) - 6);
		const displayHint = hint.length > maxHintLen ? `${hint.slice(0, Math.max(12, maxHintLen - 1))}…` : hint;
		const hintPill = pill(displayHint, muted);
		const candidates: string[][] = [
			...(ctxPill ? [[cwdPill, ctxPill, modelPill, hintPill], [ctxPill, modelPill, hintPill]] : []),
			[cwdPill, modelPill, hintPill],
			[modelPill, hintPill],
			[hintPill],
		];
		for (const cand of candidates) {
			if (fitPair(leftPills, cand)) {
				rightPills = cand;
				break;
			}
		}
	} else {
		const candidates: string[][] = [
			...(ctxPill ? [[cwdPill, ctxPill, modelPill], [ctxPill, modelPill]] : []),
			[cwdPill, modelPill],
			[modelPill],
		];
		for (const cand of candidates) {
			if (fitPair(leftPills, cand)) {
				rightPills = cand;
				break;
			}
		}
	}

	const extraLeft: string[] = [];
	if (wireStatus) {
		if (wireStatus.error) extraLeft.push(pill("wire ⚠", theme.toolError));
		else if (wireStatus.on) {
			const label = wireStatus.queued > 0 ? `wire ● ${wireStatus.queued}` : "wire ●";
			extraLeft.push(pill(label, theme.toolOk));
		} else {
			extraLeft.push(pill("wire ○", muted));
		}
	}
	if (shells > 0) extraLeft.push(pill(`${shells} shell${shells > 1 ? "s" : ""}`, theme.toolTarget));
	if (custom) extraLeft.push(pill(custom.slice(0, 40), theme.assistant));

	for (const p of extraLeft) {
		if (fitPair([...leftPills, p], rightPills)) leftPills.push(p);
	}

	const leftRendered = leftPills.join(joinSep);
	const rightRendered = rightPills.join(joinSep);
	const leftW = ansiVisibleWidth(leftRendered);
	const rightW = ansiVisibleWidth(rightRendered);
	if (leftW + rightW > available) {
		const combined = `${footerBgAnsi}${leftRendered} ${rightRendered}`;
		return `${truncateAnsi(combined, available)}${RESET}`;
	}
	const gap = " ".repeat(Math.max(0, available - leftW - rightW));
	return `${footerBgAnsi}${leftRendered}${gap}${rightRendered}${RESET}`;
}

/** Persistent 1-row workspace header strip for 013 Precision Ledger. */
export function renderLedgerHeaderStrip(
	state: Pick<ViewState, "modelName" | "cwd" | "effort" | "contextTokens" | "contextLimit" | "wireAgents" | "busy">,
	width: number,
	theme: Theme,
): string[] {
	const safeWidth = Math.max(1, width);
	const headerBg = theme.headerBg ?? theme.recessedBg ?? theme.userBg;
	const accent = theme.userRail ?? theme.header;
	const muted = theme.composerHint ?? theme.system;
	const home = homedir();
	const cwd = state.cwd || home;
	const repo = cwd === home ? "~" : cwd.split("/").filter(Boolean).pop() || "~";

	const peerCount = state.wireAgents?.length ?? 0;
	const brand = paintBold(theme.presentation === "studio" ? "◆ NAKATA STUDIO" : "NAKATA", accent);
	const repoTag = paint(repo, theme.assistant);
	const sep = paint(" · ", muted);
	const statusSeg = peerCount > 0
		? `${paintBold("●", theme.toolOk)} ${paint(`${peerCount} peer${peerCount === 1 ? "" : "s"}`, muted)}`
		: state.busy
			? `${paintBold("⠿", theme.toolRunning)} ${paint("active", theme.toolRunning)}`
			: "";

	const leftFull = statusSeg ? `${brand}${sep}${repoTag}${sep}${statusSeg}` : `${brand}${sep}${repoTag}`;
	const leftShort = `${brand}${sep}${repoTag}`;

	const modelText = `${state.modelName || "model"}${state.effort ? ` ›${state.effort}` : ""}`;
	const modelPart = paint(modelText, theme.toolName ?? theme.assistant);
	let ctxPart = "";
	if (state.contextTokens !== undefined && state.contextLimit && state.contextLimit > 0) {
		const pct = Math.min(100, Math.round((state.contextTokens / state.contextLimit) * 100));
		const ctxColor = pct >= 85 ? theme.toolError : pct >= 60 ? accent : (theme.toolTarget ?? theme.toolOk);
		ctxPart = paint(`ctx ${pct}%`, ctxColor);
	}
	const rightFull = ctxPart ? `${modelPart}${sep}${ctxPart}` : modelPart;

	const inner = Math.max(1, safeWidth - 2);
	let chosenLeft = brand;
	let chosenRight = "";
	const pairs: Array<[string, string]> = [
		[leftFull, rightFull],
		[leftShort, rightFull],
		[leftShort, ctxPart || modelPart],
		[leftShort, ""],
		[brand, ""],
	];
	for (const [l, r] of pairs) {
		const lw = ansiVisibleWidth(l);
		const rw = ansiVisibleWidth(r);
		if (lw + rw + (l && r ? 2 : 0) <= inner) {
			chosenLeft = l;
			chosenRight = r;
			break;
		}
	}
	const lw = ansiVisibleWidth(chosenLeft);
	const rw = ansiVisibleWidth(chosenRight);
	const gap = chosenRight ? " ".repeat(Math.max(1, inner - lw - rw)) : "";
	const content = safeWidth >= 4 ? ` ${chosenLeft}${gap}${chosenRight}` : truncateAnsi(chosenLeft, safeWidth);
	return bandLines([content], safeWidth, theme, headerBg, false);
}

/**
 * The rotating tip line under the status bar (TUI1 parity, d5e7012a): a dim
 * one-liner cycling through composer hints so discoverability does not end at
 * the welcome screen. Hidden on overlays that own input; width-guarded.
 */
export function renderRotatingTip(
	tip: string | undefined,
	width: number,
	theme: Theme,
): string[] {
	if (!tip) return [];
	const text = `${TIP_PREFIX}${tip}`;
	const clipped = truncateAnsi(text, Math.max(0, width));
	return [paint(clipped, theme.system)];
}

export function renderSessionDiff(
	diff: { add: number; del: number } | undefined,
	width: number,
	theme: Theme,
	/** Optional session-level ownership tally, appended after the diff total
	 *  only when it fits cleanly. NEVER weakens or replaces the diff total. */
	ownership?: { mine: number; peers: number },
): string[] {
	if (!diff || (diff.add === 0 && diff.del === 0)) return [];
	let line = `${paintBold(`+${diff.add}`, theme.toolOk)} ${paintBold(`-${diff.del}`, theme.toolError)}${paint("  lines this session", theme.system)}`;
	// Append a compact ownership tail only when there is peer work to report AND
	// the whole line still fits on one row (footer stays clean, never dense).
	if (ownership && ownership.peers > 0) {
		const tail = `${paint(" · ", theme.system)}${paint(`${ownership.mine} mine`, theme.toolOk)}${paint(" · ", theme.system)}${paint(`${ownership.peers} peer hunk${ownership.peers === 1 ? "" : "s"}`, theme.goal ?? theme.header)}`;
		if (ansiVisibleWidth(` ${line}${tail}`) <= width) line += tail;
	}
	return wrapLine(` ${line}`, width);
}

/** Pull the task-bearing clause out of a copied structured goal. This is a
 * display-only projection: the complete condition remains the source of truth
 * for the loop, audit history, and provider prompt. */
function goalStatusFocus(condition: string): string {
	const normalized = condition.replace(/\s+/g, " ").trim();
	if (!normalized) return "goal";
	const taskMarker = /(?:^|\s)(?:GÖREV|GOAL|HEDEF)\s*:\s*/iu.exec(normalized);
	let focus = normalized;
	if (taskMarker) {
		focus = normalized.slice(taskMarker.index + taskMarker[0].length);
		const nextSection = /\s+(?:ADIMLAR|STEPS?|BAŞARI(?:\s+KRİTERİ)?|SUCCESS|KANIT|EVIDENCE|KISITLAR|CONSTRAINTS|MEVCUT DAVRANIŞ|DÜŞÜNÜLEN YAKLAŞIMLAR|SORU)\s*:/iu.exec(focus);
		if (nextSection) focus = focus.slice(0, nextSection.index);
	}
	const sentence = /^(.+?[.!?])(?:\s|$)/u.exec(focus.trim())?.[1];
	return sentence?.trim() || focus.trim() || normalized;
}

/** Width-bounded plain-text label with an explicit omission marker. */
function truncateGoalStatusLabel(text: string, width: number): string {
	const chars = Array.from(text);
	if (chars.length <= width) return text;
	if (width <= 1) return "…";
	const head = chars.slice(0, width - 1).join("");
	const lastSpace = head.lastIndexOf(" ");
	return `${lastSpace >= Math.floor(width / 2) ? head.slice(0, lastSpace) : head}…`;
}

export function renderGoalStatus(
	goal: ViewState["goal"],
	width: number,
	theme: Theme,
): string[] {
	if (!goal) return [];
	const prefix = "◇ goal ";
	const fullMeta = ` (${goal.elapsed})${goal.paused ? " paused" : ""}`;
	const compactMeta = goal.paused ? " paused" : "";
	// Keep the goal indicator useful on narrow terminals: preserve the full time
	// tail when it fits, otherwise keep only the paused state, then give all
	// remaining room to the actual task label.
	const minTaskWidth = 12;
	const meta =
		width - prefix.length - fullMeta.length >= minTaskWidth
			? fullMeta
			: width - prefix.length - compactMeta.length >= minTaskWidth
				? compactMeta
				: "";
	const taskWidth = Math.max(1, width - prefix.length - meta.length);
	const task = truncateGoalStatusLabel(goalStatusFocus(goal.condition), taskWidth);
	const line = `${paintBold(prefix.trimEnd(), theme.goal ?? theme.header)} ${paint(task, theme.assistant)}${paint(meta, theme.system)}`;
	return [fitAnsi(line, Math.max(1, width))];
}

/**
 * Render the closing line of a finished turn as ONE quiet line in the status
 * rail: `12.4s · 18.2k in / 1.1k out`. A success carries no "✓ Completed"
 * stamp; only failures keep their `✗ Failed/Interrupted` label.
 */
export function renderTurnSummary(
	summary: TurnSummary | null | undefined,
	width: number,
	theme: Theme,
): string[] {
	if (!summary) return [];
	const errored = summary.tone === "error";
	const parts: string[] = [];
	const duration = durationSuffix(summary.elapsedMs);
	if (duration) parts.push(duration);
	const tokens = summary.tokens;
	if (tokens && (tokens.input > 0 || tokens.output > 0)) {
		parts.push(`${compactTokens(tokens.input)} in / ${compactTokens(tokens.output)} out`);
	}
	if (!errored) {
		if (parts.length === 0) return [];
		const room = Math.max(1, width);
		const body = parts.join(" · ");
		const text = body.length > room ? `${body.slice(0, Math.max(1, room - 1))}…` : body;
		return [paint(text, theme.system)];
	}
	const label = summary.label.trim();
	if (!label && parts.length === 0) return [];
	const mark = "✗";
	const room = Math.max(1, width - mark.length - 1);
	const body = [label, ...parts].filter(Boolean).join(" · ");
	const text = body.length > room ? `${body.slice(0, Math.max(1, room - 1))}…` : body;
	return [paint(`${mark} ${text}`, theme.toolError)];
}

/**
 * Render the completion gate verdict as ONE quiet line just above the input.
 * Only a rejection/failure is worth surfacing — a passing verdict is silent.
 */
export function renderVerdict(
	verdict: string | undefined,
	width: number,
	theme: Theme,
): string[] {
	const v = verdict?.trim();
	if (!v) return [];
	const rejected = /reject|fail|block/i.test(v);
	if (!rejected) return [];
	const prefix = "⚠ ";
	const room = Math.max(1, width - prefix.length);
	const body = v.length > room ? `${v.slice(0, room - 1)}…` : v;
	return [`${paintBold(prefix.trimEnd(), theme.toolError)} ${paint(body, theme.toolError)}`];
}

/** Render the deferred-message notice and its queued message tree. */
export function renderQueued(
	queued: string[],
	width: number,
	theme: Theme,
	_busy = false,
): string[] {
	if (queued.length === 0) return [];
	const background = theme.userBg;
	const out: string[] = [];
	for (const q of queued) {
		const system = q.match(/^\[SYSTEM:\s*([^\]]+)\]\s*(.*)$/s);
		const body = system ? (system[2]?.trim() || system[1] || "") : q;
		const rendered = renderStreamedMarkdown(body, theme, width - 1);
		const lines = rendered.flatMap((ln) => wrapLine(ln, width));
		out.push(...bandLines(lines, width, theme, background, true));
	}
	return out;
}

/** Render the slash-command or @-mention autocomplete menu above the input. */
export function renderMenu(
	menu: NonNullable<ViewState["menu"]>,
	width: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
	const total = menu.matches.length;
	const start = Math.min(Math.max(0, menu.selected - 9), Math.max(0, total - 10));
	const shown = menu.matches.slice(start, start + 10);
	const nameW = Math.max(...shown.map((n) => n.length + 1), 0);
	shown.forEach((n, i) => {
		const idx = start + i;
		const sel = idx === menu.selected;
		const label =
			menu.kind === "file"
				? `@${menu.mentionDir ? `${menu.mentionDir}/` : ""}${n}`
				: `/${n}`;
		const desc = menu.kind === "file" ? "" : (menu.descriptions.get(n) ?? "");
		const line = `${sel ? "❯ " : "  "}${label.padEnd(nameW + 2)}${desc}`;
		out.push(...wrapLine(paint(line, sel ? theme.header : theme.system), width));
	});
	if (total > 10) {
		out.push(...wrapLine(paint(`  +${total - 10} more · Tab to complete`, theme.system), width));
	} else if (total > 1) {
		out.push(...wrapLine(paint("  Tab to complete", theme.system), width));
	}
	return out;
}
