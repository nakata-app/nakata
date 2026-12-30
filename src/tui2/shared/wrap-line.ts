import { stringWidth } from "../../termio/stringWidth.ts";
import { getGraphemeSegmenter } from "../../utils/intl.ts";

interface SgrState {
	fg: string;
	bg: string;
	bold: boolean;
	dim: boolean;
	italic: boolean;
	underline: boolean;
	strike: boolean;
}

function createSgrState(): SgrState {
	return { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false, strike: false };
}

function applySgr(state: SgrState, token: string): void {
	const inner = token.slice(2, -1);
	if (!inner || inner === "0") {
		state.fg = "";
		state.bg = "";
		state.bold = false;
		state.dim = false;
		state.italic = false;
		state.underline = false;
		state.strike = false;
		return;
	}
	const parts = inner.split(";");
	for (let i = 0; i < parts.length; i += 1) {
		const code = Number(parts[i]);
		if (code === 0) {
			state.fg = "";
			state.bg = "";
			state.bold = false;
			state.dim = false;
			state.italic = false;
			state.underline = false;
			state.strike = false;
		} else if (code === 1) state.bold = true;
		else if (code === 2) state.dim = true;
		else if (code === 3) state.italic = true;
		else if (code === 4) state.underline = true;
		else if (code === 9) state.strike = true;
		else if (code === 22) {
			state.bold = false;
			state.dim = false;
		} else if (code === 23) state.italic = false;
		else if (code === 24) state.underline = false;
		else if (code === 29) state.strike = false;
		else if (code === 39) state.fg = "";
		else if (code === 49) state.bg = "";
		else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) state.fg = `\x1b[${code}m`;
		else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) state.bg = `\x1b[${code}m`;
		else if (code === 38 || code === 48) {
			const mode = Number(parts[i + 1]);
			if (mode === 5 && i + 2 < parts.length) {
				const seq = `\x1b[${code};5;${parts[i + 2]}m`;
				if (code === 38) state.fg = seq;
				else state.bg = seq;
				i += 2;
			} else if (mode === 2 && i + 4 < parts.length) {
				const seq = `\x1b[${code};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}m`;
				if (code === 38) state.fg = seq;
				else state.bg = seq;
				i += 4;
			}
		}
	}
}

function emitSgr(state: SgrState): string {
	let out = "";
	if (state.bold) out += "\x1b[1m";
	if (state.dim) out += "\x1b[2m";
	if (state.italic) out += "\x1b[3m";
	if (state.underline) out += "\x1b[4m";
	if (state.strike) out += "\x1b[9m";
	if (state.fg) out += state.fg;
	if (state.bg) out += state.bg;
	return out;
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

function stripLeadingVisibleSpaces(raw: string): string {
	let out = "";
	let skipping = true;
	let i = 0;
	const len = raw.length;
	while (i < len) {
		const escIdx = raw.indexOf("\x1b", i);
		const chunkEnd = escIdx === -1 ? len : escIdx;
		if (chunkEnd > i) {
			if (skipping) {
				let s = i;
				while (s < chunkEnd && raw.charCodeAt(s) === 0x20) s += 1;
				if (s < chunkEnd) {
					skipping = false;
					out += raw.slice(s, chunkEnd);
				}
			} else {
				out += raw.slice(i, chunkEnd);
			}
		}
		if (escIdx === -1) break;
		const next = raw.charCodeAt(escIdx + 1);
		if (next === 0x5b /* '[' */) {
			let j = escIdx + 2;
			while (j < len && ((raw.charCodeAt(j) >= 0x30 && raw.charCodeAt(j) <= 0x39) || raw.charCodeAt(j) === 0x3b)) j += 1;
			if (j < len && raw.charCodeAt(j) === 0x6d) {
				out += raw.slice(escIdx, j + 1);
				i = j + 1;
				continue;
			}
		} else if (raw.startsWith("\x1b]8;;", escIdx)) {
			let j = escIdx + 5;
			let endPos = -1;
			while (j < len) {
				const c = raw.charCodeAt(j);
				if (c === 0x07) {
					endPos = j + 1;
					break;
				}
				if (c === 0x1b && raw.charCodeAt(j + 1) === 0x5c) {
					endPos = j + 2;
					break;
				}
				j += 1;
			}
			if (endPos !== -1) {
				out += raw.slice(escIdx, endPos);
				i = endPos;
				continue;
			}
		}
		if (!skipping) out += raw[escIdx]!;
		i = escIdx + 1;
	}
	return out;
}

function visibleWidthFast(text: string): number {
	if (!text) return 0;
	if (text.indexOf("\x1b") === -1 && isPrintableAscii(text)) return text.length;
	return stringWidth(text);
}

/**
 * ANSI-aware word wrap used by every full-width panel renderer. Measures
 * VISIBLE display width (including wide emojis/CJK) and keeps escape codes intact.
 */
export function wrapLine(line: string, width: number): string[] {
	if (width <= 0) return [];
	const len = line.length;
	if (len === 0) return [];

	// Fast path: pure printable ASCII without ANSI escapes.
	if (line.indexOf("\x1b") === -1 && isPrintableAscii(line)) {
		if (len <= width) return [line];
		const out: string[] = [];
		const threshold = Math.floor((width + 1) / 2);
		let pos = 0;
		while (pos < len) {
			if (len - pos <= width) {
				out.push(line.slice(pos));
				break;
			}
			if (line.charCodeAt(pos + width) === 0x20) {
				out.push(line.slice(pos, pos + width));
				pos += width + 1;
				continue;
			}
			const sp = line.lastIndexOf(" ", pos + width - 1);
			if (sp > pos && sp - pos >= threshold) {
				out.push(line.slice(pos, sp));
				pos = sp + 1;
				while (pos < len && line.charCodeAt(pos) === 0x20) pos += 1;
			} else {
				out.push(line.slice(pos, pos + width));
				pos += width;
			}
		}
		return out;
	}

	const out: string[] = [];
	const threshold = Math.floor((width + 1) / 2);
	let current = "";
	let currentWidth = 0;
	const sgr = createSgrState();
	let lastOsc8 = "";
	let breakAtRaw = -1;
	let breakAtCol = -1;

	const emitWrap = (onSpace: boolean): void => {
		if (onSpace) {
			out.push(lastOsc8 ? `${current}\x1b]8;;\x1b\\` : current);
			current = `${lastOsc8}${emitSgr(sgr)}`;
			currentWidth = 0;
			breakAtRaw = -1;
			breakAtCol = -1;
			return;
		}
		const useWordBreak = breakAtRaw > 0 && breakAtCol >= threshold;
		const cut = useWordBreak ? breakAtRaw : current.length;
		const lineSlice = current.slice(0, cut);
		out.push(lastOsc8 ? `${lineSlice}\x1b]8;;\x1b\\` : lineSlice);
		const rawRest = useWordBreak ? current.slice(cut) : "";
		const rest = useWordBreak ? stripLeadingVisibleSpaces(rawRest) : "";
		const prefix = `${lastOsc8}${emitSgr(sgr)}`;
		if (rest) {
			current = prefix + rest;
			currentWidth = visibleWidthFast(rest);
		} else {
			current = prefix;
			currentWidth = 0;
		}
		breakAtRaw = -1;
		breakAtCol = -1;
	};

	const pushAsciiRun = (start: number, end: number): void => {
		let pos = start;
		while (pos < end) {
			const rem = width - currentWidth;
			if (rem > 0) {
				const take = Math.min(end - pos, rem);
				const slice = line.slice(pos, pos + take);
				const sp = slice.lastIndexOf(" ");
				if (sp !== -1) {
					breakAtRaw = current.length + sp;
					breakAtCol = currentWidth + sp;
				}
				current += slice;
				currentWidth += take;
				pos += take;
				if (pos >= end) break;
			}
			const ch = line[pos]!;
			pos += 1;
			if (currentWidth > 0 && currentWidth + 1 > width) {
				if (ch === " ") {
					emitWrap(true);
					continue;
				}
				emitWrap(false);
			}
			if (ch === " ") {
				breakAtRaw = current.length;
				breakAtCol = currentWidth;
			}
			current += ch;
			currentWidth += 1;
		}
	};

	let i = 0;
	while (i < len) {
		const escIdx = line.indexOf("\x1b", i);
		const chunkEnd = escIdx === -1 ? len : escIdx;
		if (chunkEnd > i) {
			if (isPrintableAsciiRange(line, i, chunkEnd)) {
				pushAsciiRun(i, chunkEnd);
			} else {
				const chunk = line.slice(i, chunkEnd);
				for (const { segment: ch } of getGraphemeSegmenter().segment(chunk)) {
					const cw = ch.length === 1 && ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) < 0x7f ? 1 : stringWidth(ch);
					if (currentWidth > 0 && currentWidth + cw > width) {
						if (ch === " ") {
							emitWrap(true);
							continue;
						}
						emitWrap(false);
					}
					if (ch === " ") {
						breakAtRaw = current.length;
						breakAtCol = currentWidth;
					}
					current += ch;
					currentWidth += cw;
				}
			}
		}
		if (escIdx === -1) break;
		const next = line.charCodeAt(escIdx + 1);
		if (next === 0x5b /* '[' */) {
			let j = escIdx + 2;
			while (j < len && ((line.charCodeAt(j) >= 0x30 && line.charCodeAt(j) <= 0x39) || line.charCodeAt(j) === 0x3b)) j += 1;
			if (j < len && line.charCodeAt(j) === 0x6d) {
				const tok = line.slice(escIdx, j + 1);
				current += tok;
				applySgr(sgr, tok);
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
				if (c === 0x1b && line.charCodeAt(j + 1) === 0x5c) {
					endPos = j + 2;
					break;
				}
				j += 1;
			}
			if (endPos !== -1) {
				const tok = line.slice(escIdx, endPos);
				current += tok;
				if (tok === "\x1b]8;;\x1b\\" || tok === "\x1b]8;;\x07") {
					lastOsc8 = "";
				} else {
					lastOsc8 = tok;
				}
				i = endPos;
				continue;
			}
		}
		// Unrecognized escape byte: copy literally
		current += line[escIdx]!;
		i = escIdx + 1;
	}
	if (current.length > 0 && (visibleWidthFast(current) > 0 || out.length === 0)) {
		out.push(current);
	}
	return out;
}
