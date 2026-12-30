// Block-level markdown -> ANSI string[] renderer for the immediate-mode TUI.
// Pure, stateless, no React/Ink. Mirrors src/tui/markdown.tsx's parsing logic
// (block categories, GFM tables, spacing rules, streaming safety) but emits
// ANSI-painted strings instead of React elements. The inline tokenizer is the
// same; the block walker walks the same states. Render width is unknown here;
// the caller wraps each output line via view.ts wrapLine.

import { stringWidth } from "../termio/stringWidth.ts";
import { supportsHyperlinks } from "../termio/supports-hyperlinks.ts";
import { colorToAnsi, diffAddBg, diffRemoveBg, type Theme } from "./shared/theme.ts";

const RESET = "\x1b[0m";
const ST = "\x1b\\";

function paint(text: string, color: string | undefined): string {
	if (!color || text.length === 0) return text;
	return `${colorToAnsi(color)}${text}${RESET}`;
}

// Foreground-only variant (closes with \x1b[39m, not a full \x1b[0m) so the
// fenced-code ANSI keeps the enclosing scope colour on the fence markers.
function paintFg(text: string, color: string | undefined): string {
	if (!color || text.length === 0) return text;
	return `${colorToAnsi(color)}${text}\x1b[39m`;
}

function paintBold(text: string, color: string | undefined): string {
	if (!color || text.length === 0) return `\x1b[1m${text}${RESET}`;
	return `\x1b[1m${colorToAnsi(color)}${text}${RESET}`;
}

function heading(text: string, level: number, theme: Theme): string {
	if (theme.name !== "amethyst") return paintBold(text, theme.markdown.heading);
	const style = level === 1 ? "\x1b[1;4m" : level === 2 ? "\x1b[1m" : level === 3 ? "\x1b[1;3m" : "\x1b[3m";
	return `${style}${colorToAnsi(theme.markdown.heading)}${text}${RESET}`;
}

function link(text: string, theme: Theme, href?: string): string {
	const url = (href ?? text).trim();
	const styled = `${theme.name === "amethyst" ? "\x1b[4m" : ""}${paint(text, theme.markdown.link)}`;
	if (supportsHyperlinks() && /^(https?|file|vscode|cursor):/i.test(url)) {
		return `\x1b]8;;${url}${ST}${styled}\x1b]8;;${ST}`;
	}
	return styled;
}

// Fenced-code syntax highlighting via highlight.js, mapped to the theme's
// `syntax` tones (scope -> formatter). When the theme has no `syntax` palette
// OR the language is unknown, the code renders in the plain code colour (no
// highlighting).
import { type HighlightTheme, highlightToLines } from "./syntax-highlight.ts";

export function buildSyntaxTheme(theme: Theme): HighlightTheme | undefined {
	if (!theme.syntaxKeyword) return undefined;
	// Use a foreground-only reset (\x1b[39m) rather than paint's full \x1b[0m so
	// each scope span closes with [39m, keeping the enclosing scope colour across
	// whitespace.
	const fg = (color: string | undefined) => (text: string) => {
		const c = color ?? theme.markdown.code;
		return `${colorToAnsi(c)}${text}\x1b[39m`;
	};
	// Scope map from highlight.js classes to theme syntax tokens.
	return {
		keyword: fg(theme.syntaxKeyword),
		built_in: fg(theme.syntaxType),
		literal: fg(theme.syntaxNumber),
		number: fg(theme.syntaxNumber),
		regexp: fg(theme.syntaxString),
		string: fg(theme.syntaxString),
		comment: fg(theme.syntaxComment),
		doctag: fg(theme.syntaxComment),
		function: fg(theme.syntaxFunction),
		title: fg(theme.syntaxFunction),
		class: fg(theme.syntaxType),
		type: fg(theme.syntaxType),
		tag: fg(theme.syntaxPunctuation),
		name: fg(theme.syntaxKeyword),
		attr: fg(theme.syntaxVariable),
		variable: fg(theme.syntaxVariable),
		params: fg(theme.syntaxVariable),
		operator: fg(theme.syntaxOperator),
		punctuation: fg(theme.syntaxPunctuation),
		// No `default`: unscoped text stays plain (upstream buildCliHighlightTheme
		// has no default key), so inter-token whitespace is not recoloured.
	};
}

// Inline tokenizer: code, link, autolink, bare url, strikethrough, bold, italic.
// Precedence left-to-right: code > [text](url) > <url> > bare url > ~~ ** * _.
// Non-nesting by design (same as TUI1).
const INLINE =
	/(`[^`]+`)|(\[[^\]]+\]\([^)]+\))|(<(?:https?|file):\/\/[^>\s]+>)|((?:https?|file):\/\/[^\s<>)\]]+)|(~~[^~]+~~)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(_[^_\n]+_)|((?:[\w.-]+\/)+[\w.-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|rs|py|go|sh|toml|yaml|yml|html|css|sql|log)\b|--[A-Za-z][\w-]*|\b[A-Za-z][A-Za-z0-9_]*_[A-Za-z0-9_]+\b|\b[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}\b)/;
const LINK_RE = /^\[([^\]]+)\]\(([^)]+)\)$/;
const URL_TRAIL_RE = /[.,;:!?]+$/;

// Words that match the kebab-case branch of the code-token pattern but are
// ordinary prose (avoid recolouring Turkish/English hyphenated words).
const CODEISH_DENY = new Set([
	"back-up", "cut-off", "follow-up", "full-time", "part-time", "real-time",
	"state-of-the-art", "well-known", "side-by-side", "day-to-day", "ve/veya", "and/or", "and/veya", "or/veya", "i/y",
]);

function isCodeish(tok: string): boolean {
	if (!/[A-Za-z]/.test(tok)) return false; // ratios/dates like 1/2, 12/31/2026
	if (CODEISH_DENY.has(tok.toLowerCase())) return false;
	return true;
}

/** Inline markdown -> ANSI-painted string. Same logic as view.ts inlineMarkdown
 *  but lives here so the block parser is self-contained. Supports strikethrough,
 *  autolinks, and bare-URL trailing-punctuation trim (parity with TUI1). */
export function inlineMarkdown(text: string, theme: Theme): string {
	let rest = text;
	let out = "";
	while (rest.length > 0) {
		const m = INLINE.exec(rest);
		if (!m) {
			out += rest;
			break;
		}
		if (m.index > 0) out += rest.slice(0, m.index);
		const tok = m[0];
		if (tok.startsWith("`")) {
			const inner = tok.slice(1, -1);
			if (/^https?:\/\/\S+$/i.test(inner) || /^file:\/\/\S+$/i.test(inner)) {
				out += link(inner, theme);
			} else {
				// ALL inline code gets the single inlineCode accent: body text
				// stays terminal-native, `code` carries the one accent.
				// A past "dual semantic accent" experiment routed most identifiers
				// to a second muted colour; it read as flat/one-tone and was removed.
				out += paint(inner, theme.markdown.inlineCode);
			}
		} else if (tok.startsWith("~~")) {
			out += `\x1b[9m${tok.slice(2, -2)}${RESET}`;
		} else if (tok.startsWith("**")) {
			out += paintBold(tok.slice(2, -2), theme.markdown.heading);
		} else if (tok.startsWith("[")) {
			const lm = LINK_RE.exec(tok);
			if (lm) {
				const url = lm[2]?.trim() ?? "";
				const styledUrl =
					supportsHyperlinks() && /^(https?|file|vscode|cursor):/i.test(url)
						? `\x1b]8;;${url}${ST}${paint(` (${lm[2]})`, theme.system)}\x1b]8;;${ST}`
						: paint(` (${lm[2]})`, theme.system);
				out += link(lm[1] ?? "", theme, url);
				out += styledUrl;
			} else {
				out += tok;
			}
		} else if (tok.startsWith("<")) {
			out += link(tok.slice(1, -1), theme);
		} else if (tok.startsWith("http") || tok.startsWith("file://")) {
			const tr = URL_TRAIL_RE.exec(tok);
			const trail = tr ? tr[0] : "";
			const url = trail ? tok.slice(0, -trail.length) : tok;
			out += link(url, theme);
			if (trail) out += trail;
		} else if (tok.startsWith("*") || tok.startsWith("_")) {
			out += `\x1b[3m${tok.slice(1, -1)}${RESET}`;
		} else if (isCodeish(tok)) {
			out += paint(tok, theme.markdown.inlineCode);
		} else {
			out += tok;
		}
		rest = rest.slice(m.index + tok.length);
	}
	return out;
}

/** Plain text of an inline string, markup stripped. Used to measure a table
 *  cell's DISPLAY width so box borders align with styled content. */
function stripInline(text: string): string {
	let rest = text;
	let out = "";
	while (rest.length > 0) {
		const m = INLINE.exec(rest);
		if (!m) {
			out += rest;
			break;
		}
		out += rest.slice(0, m.index);
		const tok = m[0];
		if (tok.startsWith("[")) {
			const lm = LINK_RE.exec(tok);
			out += lm ? `${lm[1]} (${lm[2]})` : tok;
		} else if (tok.startsWith("<")) {
			out += tok.slice(1, -1);
		} else if (tok.startsWith("http") || tok.startsWith("file://")) {
			out += tok;
		} else if (tok.startsWith("**") || tok.startsWith("~~")) {
			out += tok.slice(2, -2);
		} else if (tok.startsWith("*") || tok.startsWith("_")) {
			out += tok.slice(1, -1);
		} else {
			out += tok;
		}
		rest = rest.slice(m.index + tok.length);
	}
	return out;
}

/** Remove unmatched inline delimiters from the currently streaming tail.
 *  Stream-safe: a half-streamed `**` won't render bold prematurely. */
export function stableStreamingMarkdown(text: string): string {
	const fences = text.match(/^\s*```/gm)?.length ?? 0;
	if (fences % 2 === 1) return text;
	const lineStart = text.lastIndexOf("\n") + 1;
	let line = text.slice(lineStart);
	if (/^\s*```/.test(line)) return text;
	for (const delimiter of ["**", "~~", "`"] as const) {
		const positions: number[] = [];
		let from = 0;
		while (from < line.length) {
			const at = line.indexOf(delimiter, from);
			if (at < 0) break;
			positions.push(at);
			from = at + delimiter.length;
		}
		if (positions.length % 2 === 1) {
			const at = positions.at(-1)!;
			line = line.slice(0, at) + line.slice(at + delimiter.length);
		}
	}
	return text.slice(0, lineStart) + line;
}

/** Should this block be run through the markdown renderer, or printed as-is?
 *  Same narrow test as TUI1: only fenced code (2+ fences) and pipe tables
 *  (header + |---| separator) are unmistakably markdown. */
export function shouldRenderAsMarkdown(text: string): boolean {
	if (!text) return false;
	const fences = text.match(/^\s*```/gm);
	if (fences && fences.length >= 2) return true;
	const lines = text.split("\n");
	for (let i = 0; i < lines.length - 1; i++) {
		const head = lines[i] ?? "";
		const sep = lines[i + 1] ?? "";
		if (
			head.includes("|") &&
			/^\s*\|?[\s:-]*-{2,}[\s:|-]*\|/.test(sep) &&
			sep.includes("|")
		) {
			return true;
		}
	}
	return false;
}

// Block categories for spacing decisions. "blank" rows are spacers; others
// are content. Same enum as TUI1's BlockKind.
type BlockKind =
	| "blank"
	| "prose"
	| "heading"
	| "fenceBody"
	| "list"
	| "hr"
	| "quote"
	| "table";

// Returns true when two adjacent block kinds warrant a blank line between them.
// list/fenceBody/quote stay tight (no gap) when consecutive; everything else
// breathes. Parity with TUI1 needsGap.
function needsGap(prev: BlockKind, next: BlockKind): boolean {
	if (prev === "blank" || next === "blank") return false;
	if (prev === "fenceBody" && next === "fenceBody") return false;
	if (prev === "list" && next === "list") return false;
	if (prev === "quote" && next === "quote") return false;
	return true;
}

// Visible width of an ANSI-painted string (strips escape codes for measurement).
export function ansiVisibleWidth(s: string): number {
	// Display cells, not UTF-16 units: CJK/emoji glyphs occupy two columns, so
	// measuring .length under-counts and pushes box borders past the frame.
	return stringWidth(s.replace(/\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)|\x1b\[[0-9;]*m/g, ""));
}

// Pad an ANSI-painted string with trailing spaces to a target VISIBLE width.
function padAnsi(s: string, targetVisible: number): string {
	const v = ansiVisibleWidth(s);
	if (v >= targetVisible) return s;
	return `${s}${" ".repeat(targetVisible - v)}`;
}

// Word-aware split of PLAIN text into [start, end) ranges of at most `w`
// visible chars. Prefers the last space inside the window (wrapLine semantics);
// hard-splits runs longer than the column (URLs, long tokens). Ranges index the
// ORIGINAL text so the painted-string slicer stays aligned (separator spaces
// are skipped, not dropped, on the painted side too).
function splitPlainRanges(text: string, w: number): Array<[number, number]> {
	if (stringWidth(text) <= w) return [[0, text.length]];
	const out: Array<[number, number]> = [];
	let start = 0;
	while (start < text.length) {
		while (start < text.length && text[start] === " ") start++;
		if (start >= text.length) break;
		// Advance by display cells so wide glyphs never overflow the wrap column.
		let cells = 0;
		let end0 = start;
		while (end0 < text.length) {
			const cp = String.fromCodePoint(text.codePointAt(end0)!);
			const cw = stringWidth(cp);
			if (cells + cw > w) break;
			cells += cw;
			end0 += cp.length;
		}
		if (end0 >= text.length) {
			out.push([start, text.length]);
			break;
		}
		let cut = -1;
		for (let i = start; i <= end0; i++) if (text[i] === " ") cut = i;
		if (cut > start) {
			out.push([start, cut]);
			start = cut + 1;
		} else {
			const hard = end0 > start ? end0 : start + String.fromCodePoint(text.codePointAt(start)!).length;
			out.push([start, hard]);
			start = hard;
		}
	}
	return out;
}

// Slice an ANSI-painted string at the given VISIBLE ranges (from
// splitPlainRanges). Skipped separator chars are discarded on the painted side
// too; the last open SGR is re-emitted at each piece start and closed with a
// reset, so wrapped table cells keep their colour/bold across physical lines.
function slicePaintedByRanges(painted: string, ranges: Array<[number, number]>): string[] {
	if (ranges.length <= 1) return [painted];
	// Escape atoms are zero-width and must never be split: OSC 8 hyperlink
	// wrappers carry the URL, so cutting inside one emits a broken sequence.
	const ESCAPE = /\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)/;
	const out: string[] = [];
	let rest = painted;
	let visible = 0;
	let openFg = "";
	const readEscape = (): string | null => {
		const m = ESCAPE.exec(rest);
		if (!m || m.index !== 0) return null;
		rest = rest.slice(m[0].length);
		return m[0];
	};
	for (const [s, e] of ranges) {
		// Discard painted chars up to the range start (separator spaces).
		while (visible < s && rest.length > 0) {
			const esc = readEscape();
			if (esc !== null) {
				if (esc.startsWith("\x1b[")) openFg = esc === RESET ? "" : esc;
				continue;
			}
			const ch = String.fromCodePoint(rest.codePointAt(0)!);
			rest = rest.slice(ch.length);
			visible += stringWidth(ch);
		}
		// Collect the range, re-opening any active SGR at the piece start.
		let line = openFg;
		while (visible < e && rest.length > 0) {
			const esc = readEscape();
			if (esc !== null) {
				if (esc.startsWith("\x1b[")) openFg = esc === RESET ? "" : esc;
				line += esc;
				continue;
			}
			const ch = String.fromCodePoint(rest.codePointAt(0)!);
			line += ch;
			rest = rest.slice(ch.length);
			visible += stringWidth(ch);
		}
		if (openFg) line += RESET;
		out.push(line);
	}
	return out;
}

// Wrap one table cell to its column width: returns 1+ painted physical lines,
// each at most `w` visible chars, preserving inline styling across breaks.
function wrapCellToWidth(painted: string, plain: string, w: number): string[] {
	if (w < 1) w = 1;
	if (plain.length <= w) return [painted];
	return slicePaintedByRanges(painted, splitPlainRanges(plain, w));
}

/** Render a markdown block to ANSI-painted lines. Pure: same input + theme
 *  yields the same string[] output. The block walker mirrors TUI1's
 *  renderMarkdown state machine (fence toggle, table buffer, needsGap
 *  spacers, list dedent gaps) but emits strings. */
// Normalize the handful of raw HTML tags that leak into model/tool output so
// they don't render literally (e.g. a stray "<br>" printed as text). <br> and
// <hr> become line breaks; other common formatting tags (<b>,<i>,<p>,<span>,
// <div>,<code>,<em>,<strong>) are stripped to their inner text. Deliberately
// conservative: only these well-known tags, so real angle-bracket prose
// ("a < b") and fenced code are left intact.
function normalizeStrayHtml(text: string): string {
	return text
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<hr\s*\/?>/gi, "\n")
		.replace(/<\/?(?:b|i|p|span|div|code|em|strong|u|small|sub|sup)>/gi, "");
}

const TUI2_FENCE_CHUNK_LINES = 16;
const TUI2_FENCE_OVERLAP_LINES = 8;
const tui2FenceBodyCache = new Map<string, string[]>();
const tui2FenceChunkCache = new Map<string, string[]>();

function setTui2Bounded(cache: Map<string, string[]>, key: string, val: string[], max: number): void {
	if (cache.size >= max) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, val);
}

function highlightTui2FenceSlice(
	fenceBuf: readonly string[],
	startIdx: number,
	endIdx: number,
	fenceLang: string | undefined,
	syntaxTheme: HighlightTheme | undefined,
	theme: Theme,
	indentCode: boolean,
): string[] {
	const overlapStart = Math.max(0, startIdx - TUI2_FENCE_OVERLAP_LINES);
	const slice = fenceBuf.slice(overlapStart, endIdx);
	const hasHugeLine = slice.some((l) => l.length > 8_000);
	const highlighted =
		syntaxTheme && !hasHugeLine
			? highlightToLines(slice.join("\n"), fenceLang, syntaxTheme)
			: slice.map((l) => paint(l, theme.markdown.code));
	const overlapCount = startIdx - overlapStart;
	const out: string[] = [];
	for (let i = overlapCount; i < highlighted.length; i += 1) {
		out.push(indentCode ? `  ${highlighted[i]!}` : highlighted[i]!);
	}
	return out;
}

export function renderMarkdown(text: string, theme: Theme, width?: number): string[] {
	const rawLines = normalizeStrayHtml(text).split("\n");
	let start = 0;
	let end = rawLines.length - 1;
	while (
		start < end &&
		rawLines[start]?.trim() === "" &&
		rawLines[start + 1]?.trim() === ""
	)
		start++;
	while (end >= start && rawLines[end]?.trim() === "") end--;
	const lines = rawLines.slice(start, end + 1);

	const rows: string[] = [];
	let inFence = false;
	let fenceLang: string | undefined;
	let fenceBuf: string[] = [];
	const syntaxTheme = buildSyntaxTheme(theme);
	const flushFence = (): void => {
		if (theme.name === "amethyst" && /^(diff|patch)$/i.test(fenceLang ?? "")) {
			for (const line of fenceBuf) {
				const added = line.startsWith("+") && !line.startsWith("+++");
				const removed = line.startsWith("-") && !line.startsWith("---");
				const fg = added ? theme.toolDiffAdded ?? theme.toolOk : removed ? theme.toolDiffRemoved ?? theme.toolError : theme.toolDiffContext ?? theme.markdown.code;
				const bg = added ? colorToAnsi(diffAddBg(theme), true) : removed ? colorToAnsi(diffRemoveBg(theme), true) : "";
				pushRow(`  ${bg}${colorToAnsi(fg)}${line}${RESET}`, "fenceBody");
			}
			fenceBuf = []; fenceLang = undefined;
			return;
		}
		// Highlight the WHOLE buffered block (grammar needs full context), then push
		// each rendered line. Falls back to the plain code tone when unsupported.
		const indentCode = codeBgThemes.includes(theme.name);
		if (fenceBuf.length === 0) {
			pushRow(indentCode ? "  " : "", "fenceBody");
			fenceBuf = [];
			fenceLang = undefined;
			return;
		}
		if (fenceBuf.length <= TUI2_FENCE_CHUNK_LINES) {
			const cacheKey = `${theme.name}\0${fenceLang ?? ""}\0${indentCode ? 1 : 0}\0${fenceBuf.join("\n")}`;
			let cached = tui2FenceBodyCache.get(cacheKey);
			if (!cached) {
				cached = highlightTui2FenceSlice(
					fenceBuf,
					0,
					fenceBuf.length,
					fenceLang,
					syntaxTheme,
					theme,
					indentCode,
				);
				setTui2Bounded(tui2FenceBodyCache, cacheKey, cached, 256);
			}
			for (const body of cached) pushRow(body, "fenceBody");
			fenceBuf = [];
			fenceLang = undefined;
			return;
		}

		const fullChunks = Math.floor(fenceBuf.length / TUI2_FENCE_CHUNK_LINES);
		for (let c = 0; c < fullChunks; c += 1) {
			const cStart = c * TUI2_FENCE_CHUNK_LINES;
			const cEnd = cStart + TUI2_FENCE_CHUNK_LINES;
			const overlapStart = Math.max(0, cStart - TUI2_FENCE_OVERLAP_LINES);
			const overlapKey = overlapStart < cStart ? fenceBuf.slice(overlapStart, cStart).join("\n") : "";
			const chunkKey = fenceBuf.slice(cStart, cEnd).join("\n");
			const key = `${theme.name}\0${fenceLang ?? ""}\0${indentCode ? 1 : 0}\0${overlapKey}\0${chunkKey}`;
			let cached = tui2FenceChunkCache.get(key);
			if (!cached) {
				cached = highlightTui2FenceSlice(
					fenceBuf,
					cStart,
					cEnd,
					fenceLang,
					syntaxTheme,
					theme,
					indentCode,
				);
				setTui2Bounded(tui2FenceChunkCache, key, cached, 512);
			}
			for (const body of cached) pushRow(body, "fenceBody");
		}
		const tailStart = fullChunks * TUI2_FENCE_CHUNK_LINES;
		if (tailStart < fenceBuf.length) {
			const tail = highlightTui2FenceSlice(
				fenceBuf,
				tailStart,
				fenceBuf.length,
				fenceLang,
				syntaxTheme,
				theme,
				indentCode,
			);
			for (const body of tail) pushRow(body, "fenceBody");
		}
		fenceBuf = [];
		fenceLang = undefined;
	};
	let tableBuf: string[] = [];
	let lastKind: BlockKind = "blank";
	let lastListIndent = 0;

	const pushSpacer = (): void => {
		if (lastKind === "blank") return;
		rows.push(" ");
		lastKind = "blank";
	};

	const pushRow = (line: string, kind: BlockKind, listIndent = 0): void => {
		const dedentGap =
			kind === "list" && lastKind === "list" && listIndent < lastListIndent;
		if (dedentGap || needsGap(lastKind, kind)) pushSpacer();
		rows.push(line);
		lastKind = kind;
		if (kind === "list") lastListIndent = listIndent;
	};

	const parseRow = (l: string): string[] =>
		l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
	const isSep = (cells: string[]): boolean =>
		cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));

	const flushTable = (): void => {
		const buf = tableBuf;
		tableBuf = [];
		if (buf.length === 0) return;
		const parsed = buf.map(parseRow);
		const sepIdx = parsed.findIndex(isSep);
		if (buf.length < 2 || sepIdx === -1) {
			buf.forEach((l) =>
				pushRow(
					l.length > 0 ? paint(l, theme.assistant) : " ",
					"prose",
				),
			);
			return;
		}
		const dataRows = parsed.filter((_, idx) => idx !== sepIdx);
		const ncol = Math.max(...dataRows.map((r) => r.length));
		let colWidth = Array.from({ length: ncol }, (_, c) =>
			Math.max(1, ...dataRows.map((r) => stripInline(r[c] ?? "").length)),
		);
		// Terminal genisligi biliniyorsa tabloyu sigdir, tasarsa hucreleri kirp.
		if (typeof width === "number" && width > 0) {
			const needed = colWidth.reduce((a, b) => a + b, 0) + 3 * Math.max(0, ncol - 1) + 4;
			if (needed > width) {
				const avail = Math.max(10, width - 4 - 3 * Math.max(0, ncol - 1));
				const perCol = Math.max(3, Math.floor(avail / ncol));
				colWidth = colWidth.map((w) => Math.min(w, perCol));
			}
		}
		const horiz = (l: string, mid: string, r: string): string =>
			l + colWidth.map((w) => "-".repeat((w ?? 0) + 2)).join(mid) + r;
		// Top border (ASCII)
		rows.push(paint(horiz("+", "+", "+"), theme.markdown.border));
		dataRows.forEach((cells, ri) => {
			// Header row paints bold; every cell wraps to its (budgeted) column
			// width so a narrow terminal can never tear the box apart. Cells that
			// span multiple physical lines pad their short rows with spaces.
			const header = ri === 0;
			const cellLines = cells.map((c, ci) => {
				const cell = c ?? "";
				const w = colWidth[ci] ?? 1;
				const painted = header
					? paintBold(inlineMarkdown(cell, theme), theme.assistant)
					: paint(inlineMarkdown(cell, theme), theme.assistant);
				return wrapCellToWidth(painted, stripInline(cell), w);
			});
			const height = Math.max(1, ...cellLines.map((l) => l.length));
			for (let li = 0; li < height; li++) {
				const parts = cellLines.map((lines, ci) =>
					padAnsi(lines[li] ?? "", colWidth[ci] ?? 1),
				);
				rows.push(
					`${paint("| ", theme.markdown.border)}${parts.join(paint(" | ", theme.markdown.border))}${paint(" |", theme.markdown.border)}`,
				);
			}
			if (header) rows.push(paint(horiz("+", "+", "+"), theme.markdown.border));
		});
		rows.push(paint(horiz("+", "+", "+"), theme.markdown.border));
		lastKind = "table";
	};

	const codeBgThemes = [
		"graphite",
		"cobalt",
		"amethyst",
		"amber",
		"cyan-lab",
	];

	lines.forEach((line) => {
		const isTableRow = !inFence && /^\s*\|.*\|\s*$/.test(line);
		if (isTableRow) {
			tableBuf.push(line);
			return;
		}
		if (tableBuf.length > 0) flushTable();
		if (/^\s*```/.test(line)) {
			// Upstream shows the fence markers themselves (```lang / ```) in the muted
			// tone. On the OPENING fence capture the language; on CLOSE flush the
			// buffered, grammar-highlighted body between the two marker lines.
			if (!inFence) {
				fenceLang = line.replace(/^\s*```/, "").trim() || undefined;
				pushRow(paintFg(line.trimEnd() || "```", theme.toolMeta ?? theme.markdown.quote), "fenceBody");
				inFence = true;
			} else {
				flushFence();
				pushRow(paintFg(line.trimEnd() || "```", theme.toolMeta ?? theme.markdown.quote), "fenceBody");
				inFence = false;
			}
			return;
		}
		if (inFence) {
			fenceBuf.push(line);
			return;
		}
		if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
			pushRow(paint("─".repeat(40), theme.markdown.border), "hr");
			return;
		}
		const quote = /^(\s*)>\s?(.*)$/.exec(line);
		if (quote) {
			const body = quote[2] ?? "";
			pushRow(
				`${quote[1]}${paint("│ ", theme.markdown.quote)}${body.length > 0 ? inlineMarkdown(body, theme) : " "}`,
				"quote",
			);
			return;
		}
		const header = /^(#{1,6})(?:\s+|)(.*)$/.exec(line);
		if (header && (header[2] ?? "").trim().length > 0) {
			pushRow(heading(inlineMarkdown(header[2] ?? "", theme), header[1]!.length, theme), "heading");
			return;
		}
		const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
		if (bullet) {
			// Renders `- ` in the accent (tool-target) tone so lists read like the
			// rest of the transcript's accent-highlighted targets.
			const bulletColor = theme.toolTarget ?? theme.markdown.listMarker;
			pushRow(
				`${bullet[1]}${paint("- ", bulletColor)}${inlineMarkdown(bullet[2] ?? "", theme)}`,
				"list",
				(bullet[1] ?? "").length,
			);
			return;
		}
		const numbered = /^(\s*)(\d+)\.\s+(.*)$/.exec(line);
		if (numbered) {
			pushRow(
				`${numbered[1]}${numbered[2]}. ${inlineMarkdown(numbered[3] ?? "", theme)}`,
				"list",
				(numbered[1] ?? "").length,
			);
			return;
		}
		if (line.length === 0) {
			pushSpacer();
			return;
		}
		pushRow(paint(inlineMarkdown(line, theme), theme.assistant), "prose");
	});
	// Unterminated fence (streaming): flush whatever body was buffered so far.
	if (inFence && fenceBuf.length > 0) flushFence();
	flushTable();

	return rows;
}

// Plain fast path: content without a markdown signal (no fence, no pipe table)
// skips the block parser. Inline bold/italic/code still apply. Same two-tier
// strategy as TUI1's renderPlain.
function renderPlain(text: string, theme: Theme): string[] {
	const lines = text.split("\n");
	const out: string[] = [];
	for (const ln of lines) {
		if (ln.trim() === "") {
			out.push(" ");
			continue;
		}
		// Headings render as bold even on the plain path: the model writes
		// "## Title" and the hash must never leak into the transcript.
		const header = /^(#{1,6})(?:\s+|)(.*)$/.exec(ln);
		if (header && (header[2] ?? "").trim().length > 0) {
			out.push(
				heading(inlineMarkdown(header[2] ?? "", theme), header[1]!.length, theme),
			);
			continue;
		}
		const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(ln);
		if (bullet) {
			out.push(
				`${bullet[1]}${paint("• ", theme.markdown.listMarker)}${inlineMarkdown(bullet[2] ?? "", theme)}`,
			);
			continue;
		}
		out.push(paint(inlineMarkdown(ln, theme), theme.assistant));
	}
	return out;
}

// Stream-safe render cache: same text + theme -> same string[], bounded LRU.
// Prevents re-parsing identical streamed content on every frame.
const streamRenderCache = new Map<string, string[]>();
const STREAM_RENDER_CACHE_MAX = 96;
let streamCacheHits = 0;

export function streamCacheStats(): { size: number; hits: number } {
	return { size: streamRenderCache.size, hits: streamCacheHits };
}

/** Stream-safe markdown render: strips unmatched trailing delimiters, picks
 *  the block parser or the plain fast path, caches the result. The main entry
 *  point for assistant transcript content. */
export function renderStreamedMarkdown(text: string, theme: Theme, width?: number): string[] {
	const key = `${theme.name}\u0000${width ?? 0}\u0000${text}`;
	const hit = streamRenderCache.get(key);
	if (hit !== undefined) {
		streamCacheHits++;
		return hit;
	}
	const stable = stableStreamingMarkdown(text);
	const rows = shouldRenderAsMarkdown(stable)
		? renderMarkdown(stable, theme, width)
		: renderPlain(stable, theme);
	if (streamRenderCache.size >= STREAM_RENDER_CACHE_MAX) {
		const oldest = streamRenderCache.keys().next().value;
		if (oldest !== undefined) streamRenderCache.delete(oldest);
	}
	streamRenderCache.set(key, rows);
	return rows;
}
