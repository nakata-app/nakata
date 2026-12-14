// State-free ANSI chrome for TUI panels, borders, and selection bands.

import { stringWidth } from "../termio/stringWidth.ts";
import { ansiVisibleWidth } from "./markdown.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import { colorToAnsi, type Theme } from "./shared/theme.ts";

/**
 * Modern modal highlight: paints a full-width background band (theme.userBg)
 * behind the selected row, with bold header-coloured text on top. Mirrors the
 * Modern picker look where the active item is a filled bar rather
 * than a bare caret. Non-selected rows pass through unchanged. An optional
 * `bg` override swaps the band colour (model picker uses the pastel accent).
 * `fg` overrides the text colour on the band; `width` pads the band to the
 * full row so the selection is visible even on short rows.
 */
export function paintSelected(
	text: string,
	selected: boolean,
	theme: Theme,
	bg?: string,
	fg?: string,
	width?: number,
): string {
	if (!selected) return paint(text, theme.assistant);
	const band = colorToAnsi(bg ?? theme.userBg, true);
	const fore = colorToAnsi(fg ?? theme.header);
	// Inner paint() segments reset the background; re-open the band after each
	// RESET so the highlight spans the whole row instead of breaking midway.
	let body = text.split(RESET).join(`${RESET}${band}${fore}`);
	if (width !== undefined) {
		body = `${body}${" ".repeat(Math.max(0, width - ansiVisibleWidth(text)))}`;
	}
	return `\x1b[1m${band}${fore}${body}${RESET}`;
}

/** Help row with the command name highlighted in the header hue so the list
 *  is scannable. Selected rows keep the full-band highlight; the name still
 *  gets the accent on top. */
export function paintHelpRow(row: string, selected: boolean, theme: Theme, name: string): string {
	const _marker = selected ? "❯ " : "  ";
	const nameToken = `/${name}`;
	const idx = row.indexOf(nameToken);
	if (idx < 0) return paintSelected(row, selected, theme);
	const before = row.slice(0, idx);
	const after = row.slice(idx + nameToken.length);
	const namePainted = paintBold(nameToken, theme.header);
	if (selected) {
		const bg = colorToAnsi(theme.userBg, true);
		const fg = colorToAnsi(theme.header);
		return `\x1b[1m${bg}${fg}${before}${namePainted}${after}${RESET}`;
	}
	return `${paint(before, theme.assistant)}${namePainted}${paint(after, theme.assistant)}`;
}

/** Keep ANSI styling intact while constraining a line to a terminal cell budget. */
export function truncateAnsi(line: string, width: number): string {
	if (width <= 0) return "";
	if (ansiVisibleWidth(line) <= width) return line;
	// SGR *and* OSC 8 hyperlink wrappers are zero-width atoms: counting their
	// bytes would let a cut land inside an escape and emit a broken sequence.
	const tokens = line.split(/(\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07))/g);
	let out = "";
	let visible = 0;
	for (const token of tokens) {
		if (!token) continue;
		if (token.startsWith("\x1b[") || token.startsWith("\x1b]")) {
			out += token;
			continue;
		}
		for (const ch of token) {
			const cw = stringWidth(ch);
			if (visible + cw > width) return `${out}${RESET}`;
			out += ch;
			visible += cw;
		}
	}
	return out;
}

export function fitAnsi(line: string, width: number): string {
	const clipped = truncateAnsi(line, width);
	return `${clipped}${" ".repeat(Math.max(0, width - ansiVisibleWidth(clipped)))}`;
}

/** Ink's round bordered panel, reproduced as deterministic terminal rows. */
export function renderBorderBox(
	lines: string[],
	outerWidth: number,
	theme: Theme,
	options: { indent?: number; height?: number; borderColor?: string } = {},
): string[] {
	const indent = " ".repeat(Math.max(0, options.indent ?? 0));
	const width = Math.max(4, outerWidth);
	const contentWidth = Math.max(0, width - 4); // border + one-cell padding per side
	const borderColor = options.borderColor ?? theme.question;
	const contentRows = Math.max(lines.length, Math.max(0, (options.height ?? 0) - 2));
	// NERV HUD profili: keskin köşeli (┌─┐) border, yuvarlak (╭─╮) yerine.
	const eva = theme.presentation === "eva";
	const tl = eva ? "┌" : "╭";
	const tr = eva ? "┐" : "╮";
	const bl = eva ? "└" : "╰";
	const br = eva ? "┘" : "╯";
	const out = [
		`${indent}${paint(`${tl}${"─".repeat(width - 2)}${tr}`, borderColor)}`,
	];
	for (let i = 0; i < contentRows; i++) {
		out.push(
			`${indent}${paint("│", borderColor)} ${fitAnsi(lines[i] ?? "", contentWidth)} ${paint("│", borderColor)}`,
		);
	}
	out.push(`${indent}${paint(`${bl}${"─".repeat(width - 2)}${br}`, borderColor)}`);
	return out;
}

export function renderOverlayPanel(
	lines: string[],
	width: number,
	theme: Theme,
	borderColor?: string,
): string[] {
	const outerWidth = Math.max(4, width - 2);
	return ["", ...renderBorderBox(lines, outerWidth, theme, { indent: 1, borderColor })];
}
