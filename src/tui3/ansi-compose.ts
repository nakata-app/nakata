import { stripVTControlCharacters } from "node:util";
import { stringWidth } from "../termio/stringWidth.ts";
import { colorToAnsi } from "../tui2/shared/theme.ts";
import { getGraphemeSegmenter } from "../utils/intl.ts";

/** Normalize raw text for exact terminal column accounting (expands tabs, strips VT/control bytes). */
export function sanitizeSurfaceText(raw: string): string {
	return stripVTControlCharacters(raw)
		.replace(/\r/g, "")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
		.replace(/[\u0080-\u009f]/g, "\ufffd");
}

export const RESET = "\x1b[0m";
export const FG_RESET = "\x1b[39m";
export const BG_RESET = "\x1b[49m";
export const BOLD_ON = "\x1b[1m";
export const BOLD_OFF = "\x1b[22m";
export const DIM_ON = "\x1b[2m";
export const DIM_OFF = "\x1b[22m";
export const ITALIC_ON = "\x1b[3m";
export const ITALIC_OFF = "\x1b[23m";

export type RgbTuple = readonly [number, number, number];

const MAX_ANSI_CACHE_ENTRIES = 1024;
const fgCache = new Map<string, string>();
const bgCache = new Map<string, string>();
const rgbCache = new Map<string, RgbTuple | null>();

function setBounded<V>(cache: Map<string, V>, key: string, value: V): void {
	if (cache.size >= MAX_ANSI_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
}

const ANSI_TOKEN_RE = /(\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07))/g;

/** Parse `#rrggbb`, `#rgb`, or `rgb(r,g,b)` into numeric RGB channels. */
export function parseRgb(color: string | undefined): RgbTuple | null {
	if (!color) return null;
	const cached = rgbCache.get(color);
	if (cached !== undefined) return cached;
	let parsed: RgbTuple | null = null;
	const rgbMatch = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(color);
	if (rgbMatch) {
		parsed = [
			Math.min(255, Number(rgbMatch[1])),
			Math.min(255, Number(rgbMatch[2])),
			Math.min(255, Number(rgbMatch[3])),
		];
	} else {
		const hexMatch = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(color);
		if (hexMatch) {
			const h = hexMatch[1]!;
			const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
			parsed = [
				parseInt(full.slice(0, 2), 16),
				parseInt(full.slice(2, 4), 16),
				parseInt(full.slice(4, 6), 16),
			];
		}
	}
	setBounded(rgbCache, color, parsed);
	return parsed;
}

/** Linearly interpolate between two colors and format as `rgb(r,g,b)`. */
export function mixRgb(from: RgbTuple, to: RgbTuple, t: number): string {
	const k = Math.max(0, Math.min(1, t));
	const r = Math.round(from[0] + (to[0] - from[0]) * k);
	const g = Math.round(from[1] + (to[1] - from[1]) * k);
	const b = Math.round(from[2] + (to[2] - from[2]) * k);
	return `rgb(${r},${g},${b})`;
}

/** Cached foreground SGR escape sequence for a color string. */
export function fgSgr(color: string | undefined): string {
	if (!color) return "";
	let seq = fgCache.get(color);
	if (seq === undefined) {
		seq = colorToAnsi(color, false);
		setBounded(fgCache, color, seq);
	}
	return seq;
}

/** Cached background SGR escape sequence for a color string. */
export function bgSgr(color: string | undefined): string {
	if (!color) return "";
	let seq = bgCache.get(color);
	if (seq === undefined) {
		seq = colorToAnsi(color, true);
		setBounded(bgCache, color, seq);
	}
	return seq;
}

/** Foreground-only paint that resets only fg (`\x1b[39m`) so enclosing bg survives. */
export function paintFg(text: string, color: string | undefined): string {
	if (!text) return "";
	const fg = fgSgr(color);
	return fg ? `${fg}${text}${FG_RESET}` : text;
}

export function paintFgBold(text: string, color: string | undefined): string {
	if (!text) return "";
	const fg = fgSgr(color);
	return fg ? `${BOLD_ON}${fg}${text}${FG_RESET}${BOLD_OFF}` : `${BOLD_ON}${text}${BOLD_OFF}`;
}

export function paintFgItalic(text: string, color: string | undefined): string {
	if (!text) return "";
	const fg = fgSgr(color);
	return fg ? `${ITALIC_ON}${fg}${text}${FG_RESET}${ITALIC_OFF}` : `${ITALIC_ON}${text}${ITALIC_OFF}`;
}

export function paintFgDim(text: string, color: string | undefined): string {
	if (!text) return "";
	const fg = fgSgr(color);
	return fg ? `${DIM_ON}${fg}${text}${FG_RESET}${DIM_OFF}` : `${DIM_ON}${text}${DIM_OFF}`;
}

/** Measure visible display columns excluding CSI SGR and OSC-8 sequences. */
export function visibleWidth(line: string): number {
	if (!line) return 0;
	let width = 0;
	const tokens = line.split(ANSI_TOKEN_RE);
	for (const token of tokens) {
		if (!token) continue;
		if (token.startsWith("\x1b[") || token.startsWith("\x1b]")) continue;
		width += stringWidth(token);
	}
	return width;
}

/** Clip an ANSI-styled line to `maxWidth` terminal cells without breaking escapes. */
export function clipAnsi(line: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(line) <= maxWidth) return line;
	const tokens = line.split(ANSI_TOKEN_RE);
	let out = "";
	let col = 0;
	let hasEsc = false;
	for (const token of tokens) {
		if (!token) continue;
		if (token.startsWith("\x1b[") || token.startsWith("\x1b]")) {
			out += token;
			hasEsc = true;
			continue;
		}
		for (const ch of token) {
			const cw = stringWidth(ch);
			if (col + cw > maxWidth) {
				return hasEsc ? `${out}${RESET}` : out;
			}
			out += ch;
			col += cw;
		}
	}
	return out;
}

/** Clip or pad an ANSI-styled line to exact display width `width`. */
export function fitWidth(line: string, width: number): string {
	if (width <= 0) return "";
	const clipped = clipAnsi(line, width);
	const gap = Math.max(0, width - visibleWidth(clipped));
	return gap > 0 ? `${clipped}${" ".repeat(gap)}` : clipped;
}

export interface StyledSpan {
	text: string;
	fg?: string;
	bg?: string;
	bold?: boolean;
	italic?: boolean;
	dim?: boolean;
}

/**
 * Render styled spans onto a continuous `baseBg` surface line and pad/clip to `width`.
 * Allows independent per-span foreground (syntax) and background (word pill) colors.
 */
export function composeSurfaceSpans(
	spans: readonly StyledSpan[],
	baseBg: string | undefined,
	width?: number,
): string {
	const baseBgSeq = bgSgr(baseBg);
	let out = baseBgSeq;
	let col = 0;
	let lastBgSeq = baseBgSeq;

	for (const span of spans) {
		if (!span.text) continue;
		let text = span.text;
		if (width !== undefined) {
			if (col >= width) break;
			const w = stringWidth(text);
			if (col + w > width) {
				text = clipPlain(text, width - col);
				if (!text) break;
			}
			col += stringWidth(text);
		}
		const targetBg = span.bg ? bgSgr(span.bg) : baseBgSeq;
		const fg = span.fg ? fgSgr(span.fg) : "";
		let prefix = "";
		if (targetBg !== lastBgSeq) {
			prefix += targetBg || BG_RESET;
			lastBgSeq = targetBg;
		}
		if (span.bold) prefix += BOLD_ON;
		if (span.italic) prefix += ITALIC_ON;
		if (span.dim) prefix += DIM_ON;
		if (fg) prefix += fg;

		let suffix = "";
		if (fg) suffix += FG_RESET;
		if (span.bold || span.dim) suffix += BOLD_OFF;
		if (span.italic) suffix += ITALIC_OFF;

		out += `${prefix}${text}${suffix}`;
	}

	if (width !== undefined && col < width) {
		if (lastBgSeq !== baseBgSeq) {
			out += baseBgSeq || BG_RESET;
		}
		out += " ".repeat(width - col);
	}
	return out ? `${out}${RESET}` : "";
}

function clipPlain(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	let out = "";
	let col = 0;
	for (const ch of text) {
		const cw = stringWidth(ch);
		if (col + cw > maxCols) break;
		out += ch;
		col += cw;
	}
	return out;
}

interface SpanCell {
	text: string;
	w: number;
	fg?: string;
	bg?: string;
	bold?: boolean;
	italic?: boolean;
	dim?: boolean;
}

function sameCellStyle(a: SpanCell, b: StyledSpan): boolean {
	return a.fg === b.fg && a.bg === b.bg && a.bold === b.bold && a.italic === b.italic && a.dim === b.dim;
}

function coalesceCells(cells: readonly SpanCell[]): StyledSpan[] {
	const out: StyledSpan[] = [];
	for (const c of cells) {
		const prev = out[out.length - 1];
		if (prev && sameCellStyle(c, prev)) {
			prev.text += c.text;
		} else {
			out.push({ text: c.text, fg: c.fg, bg: c.bg, bold: c.bold, italic: c.italic, dim: c.dim });
		}
	}
	return out;
}

function segmentSpanText(text: string): string[] {
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) >= 127) {
			const out: string[] = [];
			for (const { segment } of getGraphemeSegmenter().segment(text)) {
				out.push(segment);
			}
			return out;
		}
	}
	return [...text];
}

/**
 * Wrap styled spans to display `width` without dropping characters, preserving
 * per-span syntax fg, word-pill bg, and bold/italic/dim styles across lines.
 */
export function wrapStyledSpans(
	spans: readonly StyledSpan[],
	baseBg: string | undefined,
	width: number,
	options?: {
		prefixFirst?: readonly StyledSpan[];
		prefixRest?: readonly StyledSpan[];
	},
): string[] {
	if (width <= 0) return [];
	const prefixFirst = options?.prefixFirst ?? [];
	const prefixRest = options?.prefixRest ?? [];
	const prefixFirstW = prefixFirst.reduce((sum, s) => sum + stringWidth(s.text), 0);
	const prefixRestW = prefixRest.reduce((sum, s) => sum + stringWidth(s.text), 0);

	const cells: SpanCell[] = [];
	for (const span of spans) {
		if (!span.text) continue;
		for (const g of segmentSpanText(span.text)) {
			cells.push({
				text: g,
				w: stringWidth(g),
				fg: span.fg,
				bg: span.bg,
				bold: span.bold,
				italic: span.italic,
				dim: span.dim,
			});
		}
	}
	if (cells.length === 0) {
		return [composeSurfaceSpans(prefixFirst, baseBg, width)];
	}

	const out: string[] = [];
	let current: SpanCell[] = [];
	let col = 0;
	let breakIdx = -1;
	let breakCol = -1;

	const currentPrefix = () => (out.length === 0 ? prefixFirst : prefixRest);
	const currentBodyW = () => Math.max(1, width - (out.length === 0 ? prefixFirstW : prefixRestW));

	const flush = (slice: SpanCell[]): void => {
		const prefix = currentPrefix();
		out.push(composeSurfaceSpans([...prefix, ...coalesceCells(slice)], baseBg, width));
	};

	for (const cell of cells) {
		const bodyW = currentBodyW();
		if (col > 0 && col + cell.w > bodyW) {
			if (cell.text === " ") {
				flush(current);
				current = [];
				col = 0;
				breakIdx = -1;
				breakCol = -1;
				continue;
			}
			const useWordBreak = breakIdx > 0 && breakCol >= Math.floor((bodyW + 1) / 2);
			if (useWordBreak) {
				flush(current.slice(0, breakIdx));
				let start = breakIdx;
				while (start < current.length && current[start]!.text === " ") start += 1;
				current = current.slice(start);
				col = current.reduce((sum, c) => sum + c.w, 0);
				breakIdx = -1;
				breakCol = -1;
				for (let i = 0; i < current.length; i += 1) {
					if (current[i]!.text === " ") {
						breakIdx = i;
						breakCol = current.slice(0, i).reduce((sum, c) => sum + c.w, 0);
					}
				}
			} else {
				flush(current);
				current = [];
				col = 0;
				breakIdx = -1;
				breakCol = -1;
			}
		}
		if (cell.text === " ") {
			breakIdx = current.length;
			breakCol = col;
		}
		current.push(cell);
		col += cell.w;
	}

	if (current.length > 0 || out.length === 0) {
		flush(current);
	}
	return out;
}

/**
 * Paint a pre-styled ANSI line (which may contain fg resets `\x1b[39m` or full
 * resets `\x1b[0m`) onto a full-width surface background, optionally prefixed by
 * a left accent rail.
 */
export function paintSurfaceBand(
	line: string,
	width: number,
	surfaceBg: string | undefined,
	rail?: { char: string; fg: string; padRight?: string },
): string {
	if (width <= 0) return "";
	const bg = bgSgr(surfaceBg);
	const railText = rail ? `${paintFg(rail.char, rail.fg)}${rail.padRight ?? " "}` : "";
	const railWidth = rail ? visibleWidth(railText) : 0;
	const innerWidth = Math.max(0, width - railWidth);
	const clipped = clipAnsi(line, innerWidth);
	const vis = visibleWidth(clipped);
	const pad = " ".repeat(Math.max(0, innerWidth - vis));
	const body = `${railText}${clipped}${pad}`;
	if (!bg) return body;
	// Re-apply surface bg after full resets (`\x1b[0m`) or bg resets (`\x1b[49m`)
	// while preserving foreground-only resets (`\x1b[39m`).
	const stabilized = body
		.replace(/\x1b\[0m/g, `${RESET}${bg}`)
		.replace(/\x1b\[49m/g, bg);
	return `${bg}${stabilized}${RESET}`;
}

/**
 * Render a floating card row inset from the terminal edges by `marginX` columns
 * of `canvasBg`, with an elevated `cardBg` interior and optional `┃` left rail.
 */
export function paintCardRow(
	line: string,
	totalWidth: number,
	canvasBg: string,
	cardBg: string,
	marginX = 2,
	rail?: { char: string; fg: string; padLeft?: number },
): string {
	if (totalWidth <= 0) return "";
	const padOuter = Math.max(0, Math.min(marginX, Math.floor((totalWidth - 4) / 2)));
	const cardW = Math.max(1, totalWidth - padOuter * 2);
	const leftSpace = " ".repeat(padOuter);
	const rightSpace = " ".repeat(padOuter);
	const canvasSeq = bgSgr(canvasBg);
	const cardSeq = bgSgr(cardBg);

	const innerPadLeft = " ".repeat(rail?.padLeft ?? 2);
	const railGlyph = rail ? paintFg(rail.char, rail.fg) : "";
	const prefixVis = (rail ? visibleWidth(railGlyph) : 0) + innerPadLeft.length;
	const contentW = Math.max(0, cardW - prefixVis - 1);
	const clipped = clipAnsi(line, contentW);
	const vis = visibleWidth(clipped);
	const rightInner = " ".repeat(Math.max(1, cardW - prefixVis - vis));
	const cardBody = `${railGlyph}${innerPadLeft}${clipped}${rightInner}`
		.replace(/\x1b\[0m/g, `${RESET}${cardSeq}`)
		.replace(/\x1b\[49m/g, cardSeq);

	const leftMargin = padOuter > 0 ? `${canvasSeq}${leftSpace}` : "";
	const rightMargin = padOuter > 0 ? `${canvasSeq}${rightSpace}` : "";
	return `${leftMargin}${cardSeq}${cardBody}${rightMargin}${RESET}`;
}

/**
 * Re-tint an already-painted screen line onto a hover background inside the
 * card interior (preserving outer `marginX` canvas columns and fg SGRs).
 * When `brightFg` is supplied (e.g. crisp white glow on dark themes), illuminates
 * the interior text past the left rail so hovered activity rows pop cleanly.
 */
export function recolorCardHoverRow(
	line: string,
	totalWidth: number,
	canvasBg: string,
	hoverBg: string,
	marginX = 2,
	brightFg?: string,
	boldGlow = true,
): string {
	if (totalWidth <= 0) return "";
	const padOuter = Math.max(0, Math.min(marginX, Math.floor((totalWidth - 4) / 2)));
	const canvasSeq = bgSgr(canvasBg);
	const hoverSeq = bgSgr(hoverBg);
	if (!hoverSeq) return line;
	const glowFgSeq = brightFg ? `${boldGlow ? BOLD_ON : ""}${fgSgr(brightFg)}` : "";
	const contentStart = padOuter + 2;
	// Replace every existing 48;2;...m sequence inside the card region with hoverSeq
	// while keeping outer canvas margins untouched.
	const cardW = Math.max(1, totalWidth - padOuter * 2);
	const tokens = line.split(ANSI_TOKEN_RE);
	let out = padOuter > 0 ? `${canvasSeq}${" ".repeat(padOuter)}` : "";
	out += hoverSeq;
	let col = 0;
	let glowApplied = false;
	for (const tok of tokens) {
		if (!tok) continue;
		if (tok.startsWith("\x1b[")) {
			if (col >= padOuter && col < padOuter + cardW) {
				if (tok === RESET || tok === BG_RESET) {
					out += `${RESET}${hoverSeq}`;
					if (glowFgSeq && col >= contentStart) out += glowFgSeq;
				} else if (/^\x1b\[48;/.test(tok)) {
					out += hoverSeq;
				} else if (glowFgSeq && col >= contentStart && (/^\x1b\[(?:38;|39m|2m|22m)/.test(tok))) {
					out += glowFgSeq;
				} else {
					out += tok;
				}
			}
			continue;
		}
		if (tok.startsWith("\x1b]")) {
			if (col >= padOuter && col < padOuter + cardW) out += tok;
			continue;
		}
		for (const ch of tok) {
			const cw = stringWidth(ch);
			if (col >= padOuter && col < padOuter + cardW) {
				if (glowFgSeq && !glowApplied && col >= contentStart && ch.trim().length > 0) {
					out += glowFgSeq;
					glowApplied = true;
				}
				out += ch;
			}
			col += cw;
		}
	}
	if (padOuter > 0) out += `${canvasSeq}${" ".repeat(padOuter)}`;
	return `${out}${RESET}`;
}
