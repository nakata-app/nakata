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

function isPrintableAscii(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if (c < 0x20 || c >= 0x7f) return false;
	}
	return true;
}

function isPrintableAsciiRange(text: string, start: number, end: number): boolean {
	for (let i = start; i < end; i += 1) {
		const c = text.charCodeAt(i);
		if (c < 0x20 || c >= 0x7f) return false;
	}
	return true;
}

function textWidthFast(text: string): number {
	if (!text) return 0;
	return isPrintableAscii(text) ? text.length : stringWidth(text);
}

/** Measure visible display columns excluding CSI SGR and OSC-8 sequences. */
export function visibleWidth(line: string): number {
	if (!line) return 0;
	if (line.indexOf("\x1b") === -1) {
		return isPrintableAscii(line) ? line.length : stringWidth(line);
	}
	return stringWidth(line);
}

function clipAnsiWithWidth(line: string, maxWidth: number): { text: string; width: number } {
	let out = "";
	let col = 0;
	let hasEsc = false;
	let hasOsc8 = false;
	let i = 0;
	const len = line.length;

	while (i < len) {
		const escIdx = line.indexOf("\x1b", i);
		const chunkEnd = escIdx === -1 ? len : escIdx;
		if (chunkEnd > i) {
			if (isPrintableAsciiRange(line, i, chunkEnd)) {
				const rem = maxWidth - col;
				const chunkLen = chunkEnd - i;
				if (chunkLen <= rem) {
					out += i === 0 && chunkEnd === len ? line : line.slice(i, chunkEnd);
					col += chunkLen;
				} else {
					out += line.slice(i, i + rem);
					col += rem;
					if (hasEsc) {
						return { text: hasOsc8 ? `${out}\x1b]8;;\x1b\\${RESET}` : `${out}${RESET}`, width: col };
					}
					return { text: out, width: col };
				}
			} else {
				const chunk = line.slice(i, chunkEnd);
				for (const { segment: g } of getGraphemeSegmenter().segment(chunk)) {
					const cw = g.length === 1 && g.charCodeAt(0) >= 0x20 && g.charCodeAt(0) < 0x7f ? 1 : stringWidth(g);
					if (col + cw > maxWidth) {
						if (hasEsc) {
							return { text: hasOsc8 ? `${out}\x1b]8;;\x1b\\${RESET}` : `${out}${RESET}`, width: col };
						}
						return { text: out, width: col };
					}
					out += g;
					col += cw;
				}
			}
		}
		if (escIdx === -1) break;

		const next = line.charCodeAt(escIdx + 1);
		if (next === 0x5b /* '[' */) {
			let j = escIdx + 2;
			while (j < len) {
				const c = line.charCodeAt(j);
				if ((c >= 0x30 && c <= 0x39) || c === 0x3b) {
					j += 1;
					continue;
				}
				break;
			}
			if (j < len && line.charCodeAt(j) === 0x6d /* 'm' */) {
				const tok = line.slice(escIdx, j + 1);
				out += tok;
				hasEsc = true;
				i = j + 1;
				continue;
			}
		} else if (line.startsWith("\x1b]8;;", escIdx)) {
			let j = escIdx + 5;
			let endPos = -1;
			while (j < len) {
				const c = line.charCodeAt(j);
				if (c === 0x07) {
					endPos = j + 1;
					break;
				}
				if (c === 0x1b && line.charCodeAt(j + 1) === 0x5c /* '\\' */) {
					endPos = j + 2;
					break;
				}
				j += 1;
			}
			if (endPos !== -1) {
				const tok = line.slice(escIdx, endPos);
				out += tok;
				hasEsc = true;
				hasOsc8 = tok !== "\x1b]8;;\x1b\\" && tok !== "\x1b]8;;\x07";
				i = endPos;
				continue;
			}
		}
		// Unrecognized escape byte: copy literally without advancing width.
		out += line[escIdx]!;
		i = escIdx + 1;
	}

	return { text: out, width: col };
}

/** Clip an ANSI-styled line to `maxWidth` terminal cells without breaking escapes. */
export function clipAnsi(line: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(line) <= maxWidth) return line;
	return clipAnsiWithWidth(line, maxWidth).text;
}

/** Clip or pad an ANSI-styled line to exact display width `width`. */
export function fitWidth(line: string, width: number): string {
	if (width <= 0) return "";
	const vis = visibleWidth(line);
	if (vis === width) return line;
	if (vis < width) return `${line}${" ".repeat(width - vis)}`;
	const clipped = clipAnsiWithWidth(line, width);
	const gap = width - clipped.width;
	return gap > 0 ? `${clipped.text}${" ".repeat(gap)}` : clipped.text;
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
	return composeSurfaceSpansWithPrefix([], spans, baseBg, width);
}

function composeSurfaceSpansWithPrefix(
	prefixSpans: readonly StyledSpan[],
	spans: readonly StyledSpan[],
	baseBg: string | undefined,
	width?: number,
): string {
	const baseBgSeq = bgSgr(baseBg);
	let out = baseBgSeq;
	let col = 0;
	let lastBgSeq = baseBgSeq;

	const emitList = (list: readonly StyledSpan[]) => {
		for (let i = 0; i < list.length; i += 1) {
			const span = list[i]!;
			if (!span.text) continue;
			let text = span.text;
			if (width !== undefined) {
				if (col >= width) break;
				const w = textWidthFast(text);
				if (col + w > width) {
					text = clipPlain(text, width - col);
					if (!text) break;
					col += textWidthFast(text);
				} else {
					col += w;
				}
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
	};

	if (prefixSpans.length > 0) emitList(prefixSpans);
	if (spans.length > 0 && (width === undefined || col < width)) emitList(spans);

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
	if (isPrintableAscii(text)) {
		return text.length <= maxCols ? text : text.slice(0, maxCols);
	}
	let out = "";
	let col = 0;
	for (const { segment: ch } of getGraphemeSegmenter().segment(text)) {
		const cw = ch.length === 1 && ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) < 0x7f ? 1 : stringWidth(ch);
		if (col + cw > maxCols) break;
		out += ch;
		col += cw;
	}
	return out;
}

function sameSpanStyle(a: StyledSpan, b: StyledSpan): boolean {
	return a.fg === b.fg && a.bg === b.bg && a.bold === b.bold && a.italic === b.italic && a.dim === b.dim;
}

function sumSpanWidths(spans: readonly StyledSpan[]): number {
	let sum = 0;
	for (let i = 0; i < spans.length; i += 1) {
		sum += textWidthFast(spans[i]!.text);
	}
	return sum;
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
	const prefixFirstW = sumSpanWidths(prefixFirst);
	const prefixRestW = sumSpanWidths(prefixRest);

	let hasAnyText = false;
	for (let i = 0; i < spans.length; i += 1) {
		if (spans[i]!.text) {
			hasAnyText = true;
			break;
		}
	}
	if (!hasAnyText) {
		return [composeSurfaceSpans(prefixFirst, baseBg, width)];
	}

	const out: string[] = [];
	let current: StyledSpan[] = [];
	let col = 0;
	let breakSpanIdx = -1;
	let breakCharOff = -1;
	let breakCol = -1;

	const flush = (slice: readonly StyledSpan[]): void => {
		const prefix = out.length === 0 ? prefixFirst : prefixRest;
		out.push(composeSurfaceSpansWithPrefix(prefix, slice, baseBg, width));
	};

	const pushPiece = (text: string, span: StyledSpan): void => {
		if (!text) return;
		const last = current[current.length - 1];
		if (last && sameSpanStyle(last, span)) {
			last.text += text;
		} else {
			current.push({ text, fg: span.fg, bg: span.bg, bold: span.bold, italic: span.italic, dim: span.dim });
		}
	};

	const pushPieceTrackingSpaces = (text: string, span: StyledSpan, startCol: number): void => {
		if (!text) return;
		const last = current[current.length - 1];
		let targetIdx: number;
		let baseOff: number;
		if (last && sameSpanStyle(last, span)) {
			targetIdx = current.length - 1;
			baseOff = last.text.length;
			last.text += text;
		} else {
			targetIdx = current.length;
			baseOff = 0;
			current.push({ text, fg: span.fg, bg: span.bg, bold: span.bold, italic: span.italic, dim: span.dim });
		}
		const sp = text.lastIndexOf(" ");
		if (sp !== -1) {
			breakSpanIdx = targetIdx;
			breakCharOff = baseOff + sp;
			breakCol = startCol + sp;
		}
	};

	const wrapBeforeUnit = (unitText: string, unitW: number, bodyW: number): boolean => {
		if (col === 0 || col + unitW <= bodyW) return false;
		if (unitText === " ") {
			flush(current);
			current = [];
			col = 0;
			breakSpanIdx = -1;
			breakCharOff = -1;
			breakCol = -1;
			return true;
		}
		const useWordBreak = breakCol > 0 && breakCol >= Math.floor((bodyW + 1) / 2);
		if (useWordBreak) {
			const head: StyledSpan[] = current.slice(0, breakSpanIdx);
			const splitSpan = current[breakSpanIdx]!;
			if (breakCharOff > 0) {
				head.push({
					text: splitSpan.text.slice(0, breakCharOff),
					fg: splitSpan.fg,
					bg: splitSpan.bg,
					bold: splitSpan.bold,
					italic: splitSpan.italic,
					dim: splitSpan.dim,
				});
			}
			flush(head);

			const nextCurrent: StyledSpan[] = [];
			let skippingSpaces = true;
			for (let si = breakSpanIdx; si < current.length; si += 1) {
				const s = current[si]!;
				let start = si === breakSpanIdx ? breakCharOff : 0;
				if (skippingSpaces) {
					while (start < s.text.length && s.text.charCodeAt(start) === 0x20) {
						start += 1;
					}
					if (start < s.text.length) skippingSpaces = false;
				}
				if (start < s.text.length) {
					nextCurrent.push({
						text: start === 0 ? s.text : s.text.slice(start),
						fg: s.fg,
						bg: s.bg,
						bold: s.bold,
						italic: s.italic,
						dim: s.dim,
					});
				}
			}
			current = nextCurrent;
			col = 0;
			breakSpanIdx = -1;
			breakCharOff = -1;
			breakCol = -1;
			for (let si = 0; si < current.length; si += 1) {
				const s = current[si]!;
				if (isPrintableAscii(s.text)) {
					const sp = s.text.lastIndexOf(" ");
					if (sp !== -1) {
						breakSpanIdx = si;
						breakCharOff = sp;
						breakCol = col + sp;
					}
					col += s.text.length;
				} else {
					let off = 0;
					for (const { segment: g } of getGraphemeSegmenter().segment(s.text)) {
						const gw = g.length === 1 && g.charCodeAt(0) >= 0x20 && g.charCodeAt(0) < 0x7f ? 1 : stringWidth(g);
						if (g === " ") {
							breakSpanIdx = si;
							breakCharOff = off;
							breakCol = col;
						}
						col += gw;
						off += g.length;
					}
				}
			}
		} else {
			flush(current);
			current = [];
			col = 0;
			breakSpanIdx = -1;
			breakCharOff = -1;
			breakCol = -1;
		}
		return false;
	};

	for (let sIdx = 0; sIdx < spans.length; sIdx += 1) {
		const span = spans[sIdx]!;
		const text = span.text;
		if (!text) continue;

		if (isPrintableAscii(text)) {
			let pos = 0;
			const len = text.length;
			while (pos < len) {
				const bodyW = Math.max(1, width - (out.length === 0 ? prefixFirstW : prefixRestW));
				const rem = bodyW - col;
				if (rem > 0) {
					const take = Math.min(len - pos, rem);
					const slice = pos === 0 && take === len ? text : text.slice(pos, pos + take);
					pushPieceTrackingSpaces(slice, span, col);
					col += take;
					pos += take;
					if (pos >= len) break;
				}
				// Next char overflows bodyW
				const nextCh = text[pos]!;
				pos += 1;
				if (wrapBeforeUnit(nextCh, 1, bodyW)) {
					continue;
				}
				if (nextCh === " ") {
					pushPieceTrackingSpaces(" ", span, col);
				} else {
					pushPiece(nextCh, span);
				}
				col += 1;
			}
			continue;
		}

		for (const { segment: g } of getGraphemeSegmenter().segment(text)) {
			const gw = g.length === 1 && g.charCodeAt(0) >= 0x20 && g.charCodeAt(0) < 0x7f ? 1 : stringWidth(g);
			const bodyW = Math.max(1, width - (out.length === 0 ? prefixFirstW : prefixRestW));
			if (wrapBeforeUnit(g, gw, bodyW)) {
				continue;
			}
			if (g === " ") {
				pushPieceTrackingSpaces(" ", span, col);
			} else {
				pushPiece(g, span);
			}
			col += gw;
		}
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
	const rawVis = visibleWidth(line);
	let clipped: string;
	let vis: number;
	if (rawVis <= innerWidth) {
		clipped = line;
		vis = rawVis;
	} else {
		const c = clipAnsiWithWidth(line, innerWidth);
		clipped = c.text;
		vis = c.width;
	}
	const pad = innerWidth > vis ? " ".repeat(innerWidth - vis) : "";
	const body = `${railText}${clipped}${pad}`;
	if (!bg) return body;
	// Re-apply surface bg after full resets (`\x1b[0m`) or bg resets (`\x1b[49m`)
	// while preserving foreground-only resets (`\x1b[39m`).
	let stabilized = body;
	if (stabilized.includes("\x1b[0m")) {
		stabilized = stabilized.replace(/\x1b\[0m/g, `${RESET}${bg}`);
	}
	if (stabilized.includes("\x1b[49m")) {
		stabilized = stabilized.replace(/\x1b\[49m/g, bg);
	}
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
