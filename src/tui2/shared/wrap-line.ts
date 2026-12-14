import { ansiVisibleWidth } from "../markdown.ts";

/**
 * ANSI-aware word wrap used by every full-width panel renderer. Measures
 * VISIBLE width only and keeps escape codes intact; see callers in view.ts.
 */
export function wrapLine(line: string, width: number): string[] {
	if (width <= 0) return [];
	// ANSI-aware wrap: measure VISIBLE width only, keep escape codes intact.
	// Splitting on the escape regex yields [text, ansi, text, ansi, ...].
	const tokens = line.split(/(\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)|\x1b\[[0-9;]*m)/g);
	const out: string[] = [];
	let current = "";
	let currentWidth = 0;
	// The last non-reset SGR code, re-emitted at each line break. Without it a
	// wrapped line loses its foreground colour (e.g. the white composer text
	// fell back to the terminal's default grey on the second line).
	let lastFg = "";
	let lastOsc8 = "";
	// Word-aware breaks: when a break falls strictly inside a word (the next
	// boundary is not whitespace), back up to the previous space so prose never
	// splits mid-word. breakAtRaw is the RAW string index into `current` (which
	// may carry ANSI codes) for slice() above.
	let breakAtRaw = -1;
	let breakAtCol = -1;
	for (const tok of tokens) {
		if (tok.startsWith("\x1b[")) {
			current += tok;
			if (tok === "\x1b[0m") lastFg = "";
			else lastFg = tok;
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
		for (const ch of tok) {
			if (currentWidth >= width) {
				// Always break at the last word boundary when one exists so prose
				// never splits mid-word. Hard-break at the exact overflow column
				// only for unbroken runs (long URLs, single long tokens) that
				// have no whitespace to fall back to.
				const cut =
					breakAtRaw > 0 && breakAtCol >= Math.floor((width + 1) / 2)
						? breakAtRaw
						: current.length;
				const lineSlice = current.slice(0, cut);
				out.push(lastOsc8 ? `${lineSlice}\x1b]8;;\x1b\\` : lineSlice);
				const rest = current.slice(cut);
				if (rest) {
					// Re-emit the pending SGR and OSC 8 so a reflowed remainder keeps its colour and hyperlink.
					const prefix = `${lastOsc8}${lastFg}`;
					current = prefix ? prefix + rest.replace(/^\s+/, "") : rest.replace(/^\s+/, "");
					currentWidth = ansiVisibleWidth(current);
				} else {
					current = `${lastOsc8}${lastFg}`;
					currentWidth = 0;
				}
				breakAtRaw = -1;
				breakAtCol = -1;
			}
			// Track breakpoints only on whitespace. breakAtRaw is a RAW string
			// index into `current` (which may carry ANSI codes) for slice() above.
			if (ch === " ") {
				breakAtRaw = current.length;
				breakAtCol = currentWidth;
			}
			current += ch;
			currentWidth += 1;
		}
	}
	if (current.length > 0) out.push(current);
	return out;
}
