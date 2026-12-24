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

function segmentText(tok: string): string[] {
	for (let i = 0; i < tok.length; i += 1) {
		if (tok.charCodeAt(i) >= 127) {
			const out: string[] = [];
			for (const { segment } of getGraphemeSegmenter().segment(tok)) {
				out.push(segment);
			}
			return out;
		}
	}
	return [...tok];
}

function stripLeadingVisibleSpaces(raw: string): string {
	const tokens = raw.split(/(\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)|\x1b\[[0-9;]*m)/g);
	let out = "";
	let skipping = true;
	for (const tok of tokens) {
		if (!tok) continue;
		if (tok.startsWith("\x1b[") || tok.startsWith("\x1b]")) {
			out += tok;
			continue;
		}
		if (skipping) {
			const trimmed = tok.replace(/^ +/, "");
			if (trimmed.length > 0) {
				skipping = false;
				out += trimmed;
			}
		} else {
			out += tok;
		}
	}
	return out;
}

/**
 * ANSI-aware word wrap used by every full-width panel renderer. Measures
 * VISIBLE display width (including wide emojis/CJK) and keeps escape codes intact.
 */
export function wrapLine(line: string, width: number): string[] {
	if (width <= 0) return [];
	const tokens = line.split(/(\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)|\x1b\[[0-9;]*m)/g);
	const out: string[] = [];
	let current = "";
	let currentWidth = 0;
	const sgr = createSgrState();
	let lastOsc8 = "";
	let breakAtRaw = -1;
	let breakAtCol = -1;

	const emitWrap = (dropLeadingSpace: boolean): void => {
		const useWordBreak =
			breakAtRaw > 0 && breakAtCol >= Math.floor((width + 1) / 2);
		const cut = useWordBreak ? breakAtRaw : current.length;
		const lineSlice = current.slice(0, cut);
		out.push(lastOsc8 ? `${lineSlice}\x1b]8;;\x1b\\` : lineSlice);
		const rawRest = useWordBreak ? current.slice(cut) : "";
		const rest = dropLeadingSpace || useWordBreak ? stripLeadingVisibleSpaces(rawRest) : rawRest;
		const prefix = `${lastOsc8}${emitSgr(sgr)}`;
		if (rest) {
			current = prefix + rest;
			currentWidth = stringWidth(current);
		} else {
			current = prefix;
			currentWidth = 0;
		}
		breakAtRaw = -1;
		breakAtCol = -1;
	};

	for (const tok of tokens) {
		if (!tok) continue;
		if (tok.startsWith("\x1b[")) {
			current += tok;
			applySgr(sgr, tok);
			continue;
		}
		if (tok.startsWith("\x1b]8;;")) {
			current += tok;
			if (tok === "\x1b]8;;\x1b\\" || tok === "\x1b]8;;\x07") {
				lastOsc8 = "";
			} else {
				lastOsc8 = tok;
			}
			continue;
		}
		for (const ch of segmentText(tok)) {
			const cw = stringWidth(ch);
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
	if (current.length > 0 && (stringWidth(current) > 0 || out.length === 0)) {
		out.push(current);
	}
	return out;
}
