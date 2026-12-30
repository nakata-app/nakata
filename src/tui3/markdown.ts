import { supportsHyperlinks } from "../termio/supports-hyperlinks.ts";
import { stableStreamingMarkdown } from "../tui2/markdown.ts";
import { wrapLine } from "../tui2/shared/wrap-line.ts";
import {
	bgSgr,
	FG_RESET,
	fgSgr,
	paintFg,
	paintFgBold,
	paintFgItalic,
	paintSurfaceBand,
	RESET,
	type StyledSpan,
	sanitizeSurfaceText,
	visibleWidth,
	wrapStyledSpans,
} from "./ansi-compose.ts";
import { highlightBlockToSpanLines } from "./diff-engine.ts";
import type { Tui3Theme } from "./theme.ts";

const INLINE_RE =
	/(`[^`]+`)|(\[[^\]]+\]\([^)]+\))|(<(?:https?|file):\/\/[^>\s]+>)|((?:https?|file):\/\/[^\s<>)\]]+)|(~~[^~]+~~)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(_[^_\n]+_)/;
const LINK_RE = /^\[([^\]]+)\]\(([^)]+)\)$/;
const URL_TRAIL_RE = /[.,;:!?]+$/;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{0,}:?\s*\|?\s*$/;

function renderLink(text: string, href: string, theme: Tui3Theme): string {
	const styled = `\x1b[4m${paintFg(text, theme.accentSecondary)}\x1b[24m`;
	if (supportsHyperlinks() && /^(https?|file|vscode|cursor):/i.test(href)) {
		return `\x1b]8;;${href}\x1b\\${styled}\x1b]8;;\x1b\\`;
	}
	return styled;
}

function normalizeStrayHtml(text: string): string {
	if (text.indexOf("<") === -1) return text;
	return text
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<hr\s*\/?>/gi, "\n")
		.replace(/<\/?(?:b|i|p|span|div|code|em|strong|u|small|sub|sup)>/gi, "");
}

/** Render inline markdown tokens cleanly without jarring whitespace or pill clutter. */
export function renderTui3InlineMarkdown(text: string, theme: Tui3Theme, baseFg = theme.textPrimary): string {
	let rest = text;
	let out = "";
	while (rest.length > 0) {
		const m = INLINE_RE.exec(rest);
		if (!m || m.index === undefined) {
			out += paintFg(rest, baseFg);
			break;
		}
		if (m.index > 0) {
			out += paintFg(rest.slice(0, m.index), baseFg);
		}
		const token = m[0];
		if (m[1]) {
			const inner = token.slice(1, -1);
			if (/^(?:https?|file):\/\/\S+$/i.test(inner)) {
				out += renderLink(inner, inner, theme);
			} else {
				const codeBg = bgSgr(theme.inlineCodeBg);
				const codeFg = fgSgr(theme.inlineCodeFg);
				out += `${codeBg}${codeFg}${inner}${FG_RESET}\x1b[49m`;
			}
		} else if (m[2]) {
			const lm = LINK_RE.exec(token);
			out += lm ? renderLink(lm[1]!, lm[2]!.trim(), theme) : paintFg(token, baseFg);
		} else if (m[3]) {
			const url = token.slice(1, -1);
			out += renderLink(url, url, theme);
		} else if (m[4]) {
			const trail = URL_TRAIL_RE.exec(token)?.[0] ?? "";
			const url = trail ? token.slice(0, -trail.length) : token;
			out += renderLink(url, url, theme) + paintFg(trail, baseFg);
		} else if (m[5]) {
			out += `\x1b[9m${paintFg(token.slice(2, -2), theme.textMuted)}\x1b[29m`;
		} else if (m[6]) {
			out += paintFgBold(token.slice(2, -2), theme.textPrimary);
		} else if (m[7] || m[8]) {
			out += paintFgItalic(token.slice(1, -1), theme.textSecondary);
		}
		rest = rest.slice(m.index + token.length);
	}
	return out;
}

function splitTableCells(line: string): string[] {
	let s = line.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|")) s = s.slice(0, -1);
	return s.split("|").map((c) => c.trim());
}

function renderTableBlock(rows: string[][], width: number, theme: Tui3Theme): string[] {
	if (rows.length === 0) return [];
	const colCount = Math.max(...rows.map((r) => r.length));
	if (colCount === 0) return [];

	const colGap = "  ";
	const minColW = Math.min(8, Math.max(4, Math.floor(width / Math.max(1, colCount))));
	const colWidths = new Array<number>(colCount).fill(minColW);
	for (let r = 0; r < rows.length; r++) {
		const row = rows[r]!;
		for (let c = 0; c < colCount; c++) {
			const text = row[c] ?? "";
			const styled = r === 0 ? paintFgBold(text, theme.accentPrimary) : renderTui3InlineMarkdown(text, theme);
			colWidths[c] = Math.max(colWidths[c]!, visibleWidth(styled));
		}
	}

	const gapOverhead = Math.max(0, colCount - 1) * colGap.length;
	const maxContentBudget = Math.max(colCount * 4, width - gapOverhead);
	let totalW = colWidths.reduce((a, b) => a + b, 0);
	while (totalW > maxContentBudget) {
		let maxIdx = 0;
		for (let c = 1; c < colCount; c++) {
			if (colWidths[c]! > colWidths[maxIdx]!) maxIdx = c;
		}
		const floorW = Math.min(colWidths[maxIdx]!, 4);
		if (colWidths[maxIdx]! <= floorW) break;
		colWidths[maxIdx]!--;
		totalW--;
	}

	const out: string[] = [];
	const ruleW = Math.min(width, totalW + gapOverhead);
	for (let r = 0; r < rows.length; r++) {
		const cells = rows[r]!;
		const wrappedCols = colWidths.map((w, c) => {
			const text = cells[c] ?? "";
			if (!text) return [""];
			const styled = r === 0 ? paintFgBold(text, theme.accentPrimary) : renderTui3InlineMarkdown(text, theme);
			const lines = wrapLine(styled, w);
			return lines.length > 0 ? lines : [""];
		});
		const rowHeight = Math.max(...wrappedCols.map((lines) => lines.length), 1);
		for (let lineIdx = 0; lineIdx < rowHeight; lineIdx++) {
			const joined = colWidths
				.map((w, c) => {
					const seg = wrappedCols[c]![lineIdx] ?? "";
					const vis = visibleWidth(seg);
					const pad = " ".repeat(Math.max(0, w - vis));
					return seg ? `${seg}\x1b[49m${FG_RESET}${pad}` : pad;
				})
				.join(colGap);
			out.push(joined);
		}
		if (r === 0 && rows.length > 1) {
			out.push(paintFg("─".repeat(Math.max(1, ruleW)), theme.hairline));
		}
	}
	return out.map((l) => paintSurfaceBand(l, width, theme.canvasBg));
}

const FENCE_CHUNK_LINES = 8;
const FENCE_OVERLAP_LINES = 4;
const FENCE_BODY_CACHE_MAX = 256;
const FENCE_CHUNK_CACHE_MAX = 2048;
const LIVE_TAIL_HLJS_THROTTLE_MS = 80;
const fenceBodyCache = new Map<string, string[]>();
const fenceChunkCache = new Map<string, string[]>();

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
	if (cache.size >= max) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
}

function highlightAndWrapFenceLines(
	allLines: readonly string[],
	startIdx: number,
	endIdx: number,
	lang: string | undefined,
	width: number,
	theme: Tui3Theme,
	headerRail: { char: string; fg: string; padRight?: string },
	indentSpan: StyledSpan[],
	skipHljs = false,
): string[] {
	const innerWidth = Math.max(1, width - 3);
	const overlapStart = Math.max(0, startIdx - FENCE_OVERLAP_LINES);
	const slice = allLines.slice(overlapStart, endIdx).map(sanitizeSurfaceText);
	const hasHugeLine = skipHljs || slice.some((l) => l.length > 8_000);
	const spanLines = hasHugeLine
		? slice.map((text): StyledSpan[] => [{ text, fg: theme.textPrimary }])
		: highlightBlockToSpanLines(slice, lang, theme, theme.textPrimary);
	const overlapCount = startIdx - overlapStart;
	const out: string[] = [];
	for (let idx = overlapCount; idx < spanLines.length; idx += 1) {
		const spans = spanLines[idx]!;
		for (const codePainted of wrapStyledSpans(spans, theme.codeBg, innerWidth, {
			prefixFirst: indentSpan,
			prefixRest: indentSpan,
		})) {
			out.push(paintSurfaceBand(codePainted, width, theme.codeBg, headerRail));
		}
	}
	return out;
}

function renderCodeFenceCard(
	codeLines: string[],
	lang: string | undefined,
	width: number,
	theme: Tui3Theme,
): string[] {
	const out: string[] = [];
	const headerRail = { char: "▎", fg: theme.hairline, padRight: " " };
	const langLabel = lang?.trim();
	if (langLabel) {
		out.push(paintSurfaceBand(` ${paintFg(langLabel, theme.textDim)}`, width, theme.codeBg, headerRail));
	}
	if (codeLines.length === 0) return out;

	const themeSig = `${theme.name}\0${theme.codeBg}\0${theme.textPrimary}\0${theme.hairline}`;
	const indentSpan: StyledSpan[] = [{ text: "  ", bg: theme.codeBg }];
	if (codeLines.length <= FENCE_CHUNK_LINES) {
		const cacheKey = `${themeSig}\0${width}\0${lang ?? ""}\0${codeLines.join("\n")}`;
		let cached = fenceBodyCache.get(cacheKey);
		if (!cached) {
			cached = highlightAndWrapFenceLines(
				codeLines,
				0,
				codeLines.length,
				lang,
				width,
				theme,
				headerRail,
				indentSpan,
			);
			setBoundedCache(fenceBodyCache, cacheKey, cached, FENCE_BODY_CACHE_MAX);
		}
		out.push(...cached);
		return out;
	}

	const fullChunks = Math.floor(codeLines.length / FENCE_CHUNK_LINES);
	for (let c = 0; c < fullChunks; c += 1) {
		const cStart = c * FENCE_CHUNK_LINES;
		const cEnd = cStart + FENCE_CHUNK_LINES;
		const overlapStart = Math.max(0, cStart - FENCE_OVERLAP_LINES);
		const overlapKey = overlapStart < cStart ? codeLines.slice(overlapStart, cStart).join("\n") : "";
		const chunkKey = codeLines.slice(cStart, cEnd).join("\n");
		const key = `${themeSig}\0${width}\0${lang ?? ""}\0${overlapKey}\0${chunkKey}`;
		let cached = fenceChunkCache.get(key);
		if (!cached) {
			cached = highlightAndWrapFenceLines(
				codeLines,
				cStart,
				cEnd,
				lang,
				width,
				theme,
				headerRail,
				indentSpan,
			);
			setBoundedCache(fenceChunkCache, key, cached, FENCE_CHUNK_CACHE_MAX);
		}
		for (let i = 0; i < cached.length; i += 1) out.push(cached[i]!);
	}

	const tailStart = fullChunks * FENCE_CHUNK_LINES;
	if (tailStart < codeLines.length) {
		const tail = highlightAndWrapFenceLines(
			codeLines,
			tailStart,
			codeLines.length,
			lang,
			width,
			theme,
			headerRail,
			indentSpan,
		);
		for (let i = 0; i < tail.length; i += 1) out.push(tail[i]!);
	}
	return out;
}

type MdBlockKind = "prose" | "block" | "heading" | "list" | "blank";

interface MdStreamCheckpoint {
	width: number;
	themeSig: string;
	/** Prefix of the normalized markdown string that is guaranteed settled. */
	settledPrefix: string;
	settledOut: string[];
	settledLastKind: MdBlockKind;
	settledLastListWrapped: boolean;
	/** When inside an open code fence, the fence metadata & 16-line context overlap. */
	openFence?: {
		marker: string;
		lang: string | undefined;
		overlapLines: string[];
	};
	lastTailHljsMs: number;
	prefixId: number;
}

const mdStreamCheckpoints: MdStreamCheckpoint[] = [];
let nextMdPrefixId = 1;

export interface IncrementalMarkdownResult {
	lines: string[];
	settledCount: number;
	prefixId: number;
}

function renderMarkdownTail(
	tail: string,
	width: number,
	theme: Tui3Theme,
	streamingCursor: string | undefined,
	initialOut: string[],
	initialKind: MdBlockKind,
	initialListWrapped: boolean,
	openFence?: MdStreamCheckpoint["openFence"],
	throttleOpenTailHljs = false,
): {
	out: string[];
	ranTailHljs: boolean;
	checkpoint?: Omit<MdStreamCheckpoint, "width" | "themeSig" | "prefixId" | "lastTailHljsMs">;
} {
	const cleaned = normalizeStrayHtml(tail);
	const normalized = cleaned.indexOf("\r") === -1 ? cleaned : cleaned.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	const out = initialOut;
	let i = 0;
	let lastKind: MdBlockKind = initialKind;
	let lastListWrapped = initialListWrapped;
	let ranTailHljs = false;

	// Track line start offsets in `normalized` for recording a settled checkpoint.
	const lineStarts: number[] = new Array(lines.length);
	{
		let pos = 0;
		for (let li = 0; li < lines.length; li += 1) {
			lineStarts[li] = pos;
			pos += lines[li]!.length + 1;
		}
	}

	let bestCheckpoint: Omit<MdStreamCheckpoint, "width" | "themeSig" | "prefixId" | "lastTailHljsMs"> | undefined;

	const pushBlank = () => {
		if (lastKind === "blank" || out.length === 0) return;
		out.push(paintSurfaceBand("", width, theme.canvasBg));
		lastKind = "blank";
		lastListWrapped = false;
	};

	const ensureBlockGap = (nextKind: Exclude<MdBlockKind, "blank">, nextListWrapped = false) => {
		if (lastKind === "blank" || out.length === 0) return;
		if (nextKind === "heading" || nextKind === "block") {
			pushBlank();
		} else if (
			lastKind === "block" ||
			lastKind === "heading" ||
			(lastKind === "list" && nextKind === "prose") ||
			(lastKind === "prose" && nextKind === "list")
		) {
			pushBlank();
		} else if (lastKind === "list" && nextKind === "list" && (lastListWrapped || nextListWrapped)) {
			pushBlank();
		}
	};

	if (openFence) {
		const buf: string[] = [];
		while (i < lines.length && !lines[i]!.trim().startsWith(openFence.marker)) {
			buf.push(lines[i]!);
			i += 1;
		}
		const closed = i < lines.length;
		if (closed) i += 1;

		const headerRail = { char: "▎", fg: theme.hairline, padRight: " " };
		const indentSpan: StyledSpan[] = [{ text: "  ", bg: theme.codeBg }];
		const combined = [...openFence.overlapLines, ...buf];
		const overlapLen = openFence.overlapLines.length;
		const themeSig = `${theme.name}\0${theme.codeBg}\0${theme.textPrimary}\0${theme.hairline}`;

		const fullChunks = Math.floor(buf.length / FENCE_CHUNK_LINES);
		for (let c = 0; c < fullChunks; c += 1) {
			const cStart = overlapLen + c * FENCE_CHUNK_LINES;
			const cEnd = cStart + FENCE_CHUNK_LINES;
			const overlapStart = Math.max(0, cStart - FENCE_OVERLAP_LINES);
			const overlapKey = overlapStart < cStart ? combined.slice(overlapStart, cStart).join("\n") : "";
			const chunkKey = combined.slice(cStart, cEnd).join("\n");
			const key = `${themeSig}\0${width}\0${openFence.lang ?? ""}\0${overlapKey}\0${chunkKey}`;
			let cached = fenceChunkCache.get(key);
			if (!cached) {
				cached = highlightAndWrapFenceLines(
					combined,
					cStart,
					cEnd,
					openFence.lang,
					width,
					theme,
					headerRail,
					indentSpan,
				);
				setBoundedCache(fenceChunkCache, key, cached, FENCE_CHUNK_CACHE_MAX);
			}
			for (let k = 0; k < cached.length; k += 1) out.push(cached[k]!);
		}
		if (!closed && fullChunks > 0 && fullChunks * FENCE_CHUNK_LINES < buf.length) {
			const settledLineCount = fullChunks * FENCE_CHUNK_LINES;
			const splitOffset = lineStarts[settledLineCount]!;
			bestCheckpoint = {
				settledPrefix: normalized.slice(0, splitOffset),
				settledOut: out.slice(),
				settledLastKind: "block",
				settledLastListWrapped: false,
				openFence: {
					marker: openFence.marker,
					lang: openFence.lang,
					overlapLines: combined.slice(
						Math.max(0, overlapLen + settledLineCount - FENCE_OVERLAP_LINES),
						overlapLen + settledLineCount,
					),
				},
			};
		}
		const tailStart = overlapLen + fullChunks * FENCE_CHUNK_LINES;
		if (tailStart < combined.length) {
			const skipHljs = !closed && Boolean(streamingCursor) && throttleOpenTailHljs;
			if (!skipHljs) ranTailHljs = true;
			const tailOut = highlightAndWrapFenceLines(
				combined,
				tailStart,
				combined.length,
				openFence.lang,
				width,
				theme,
				headerRail,
				indentSpan,
				skipHljs,
			);
			for (let k = 0; k < tailOut.length; k += 1) out.push(tailOut[k]!);
		}
		lastKind = "block";
		if (closed && i < lines.length) {
			bestCheckpoint = {
				settledPrefix: normalized.slice(0, lineStarts[i]!),
				settledOut: out.slice(),
				settledLastKind: "block",
				settledLastListWrapped: false,
			};
		}
	}

	while (i < lines.length) {
		const line = lines[i]!;
		const trimmed = line.trim();

		// Fenced code block
		const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
		if (fenceMatch) {
			const marker = fenceMatch[1]!;
			const lang = fenceMatch[2]!.trim() || undefined;
			const buf: string[] = [];
			i += 1;
			const codeStartLine = i;
			while (i < lines.length && !lines[i]!.trim().startsWith(marker)) {
				buf.push(lines[i]!);
				i += 1;
			}
			const closed = i < lines.length;
			if (closed) i += 1;
			ensureBlockGap("block");
			if (!closed && buf.length > FENCE_CHUNK_LINES) {
				const headerRail = { char: "▎", fg: theme.hairline, padRight: " " };
				const langLabel = lang?.trim();
				if (langLabel) {
					out.push(paintSurfaceBand(` ${paintFg(langLabel, theme.textDim)}`, width, theme.codeBg, headerRail));
				}
				const indentSpan: StyledSpan[] = [{ text: "  ", bg: theme.codeBg }];
				const themeSig = `${theme.name}\0${theme.codeBg}\0${theme.textPrimary}\0${theme.hairline}`;
				const fullChunks = Math.floor(buf.length / FENCE_CHUNK_LINES);
				for (let c = 0; c < fullChunks; c += 1) {
					const cStart = c * FENCE_CHUNK_LINES;
					const cEnd = cStart + FENCE_CHUNK_LINES;
					const overlapStart = Math.max(0, cStart - FENCE_OVERLAP_LINES);
					const overlapKey = overlapStart < cStart ? buf.slice(overlapStart, cStart).join("\n") : "";
					const chunkKey = buf.slice(cStart, cEnd).join("\n");
					const key = `${themeSig}\0${width}\0${lang ?? ""}\0${overlapKey}\0${chunkKey}`;
					let cached = fenceChunkCache.get(key);
					if (!cached) {
						cached = highlightAndWrapFenceLines(buf, cStart, cEnd, lang, width, theme, headerRail, indentSpan);
						setBoundedCache(fenceChunkCache, key, cached, FENCE_CHUNK_CACHE_MAX);
					}
					for (let k = 0; k < cached.length; k += 1) out.push(cached[k]!);
				}
				const settledCodeCount = fullChunks * FENCE_CHUNK_LINES;
				const splitLineIdx = codeStartLine + settledCodeCount;
				if (splitLineIdx < lines.length) {
					bestCheckpoint = {
						settledPrefix: normalized.slice(0, lineStarts[splitLineIdx]!),
						settledOut: out.slice(),
						settledLastKind: "block",
						settledLastListWrapped: false,
						openFence: {
							marker,
							lang,
							overlapLines: buf.slice(Math.max(0, settledCodeCount - FENCE_OVERLAP_LINES), settledCodeCount),
						},
					};
				}
				if (settledCodeCount < buf.length) {
					const skipHljs = Boolean(streamingCursor) && throttleOpenTailHljs;
					if (!skipHljs) ranTailHljs = true;
					const tailOut = highlightAndWrapFenceLines(
						buf,
						settledCodeCount,
						buf.length,
						lang,
						width,
						theme,
						headerRail,
						indentSpan,
						skipHljs,
					);
					for (let k = 0; k < tailOut.length; k += 1) out.push(tailOut[k]!);
				}
			} else {
				out.push(...renderCodeFenceCard(buf, lang, width, theme));
				if (closed && i < lines.length && lines.length > 80) {
					bestCheckpoint = {
						settledPrefix: normalized.slice(0, lineStarts[i]!),
						settledOut: out.slice(),
						settledLastKind: "block",
						settledLastListWrapped: false,
					};
				}
			}
			lastKind = "block";
			continue;
		}

		// Blank line
		if (!trimmed) {
			pushBlank();
			i += 1;
			continue;
		}

		// Horizontal rule
		if (/^([-*_])\1{2,}$/.test(trimmed)) {
			ensureBlockGap("block");
			out.push(paintSurfaceBand(paintFg("─".repeat(Math.min(width, 48)), theme.hairline), width, theme.canvasBg));
			lastKind = "block";
			i += 1;
			continue;
		}

		// Heading
		const headMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
		if (headMatch) {
			ensureBlockGap("heading");
			const level = headMatch[1]!.length;
			const title = headMatch[2]!;
			const color = level <= 2 ? theme.accentPrimary : theme.accentSecondary;
			const styled = `\x1b[1m${renderTui3InlineMarkdown(title, theme, color)}\x1b[22m`;
			for (const w of wrapLine(styled, width)) {
				out.push(paintSurfaceBand(w, width, theme.canvasBg));
			}
			lastKind = "heading";
			i += 1;
			continue;
		}

		// GFM table
		if (line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
			ensureBlockGap("block");
			const tableRows: string[][] = [splitTableCells(line)];
			i += 2;
			while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
				tableRows.push(splitTableCells(lines[i]!));
				i += 1;
			}
			out.push(...renderTableBlock(tableRows, width, theme));
			lastKind = "block";
			continue;
		}

		// Blockquote
		if (trimmed.startsWith(">")) {
			ensureBlockGap("block");
			const quoteBody = trimmed.replace(/^>\s?/, "");
			const painted = renderTui3InlineMarkdown(quoteBody, theme, theme.textSecondary);
			const rail = { char: "▎", fg: theme.accentThinking, padRight: " " };
			for (const w of wrapLine(painted, Math.max(1, width - 2))) {
				out.push(paintSurfaceBand(w, width, theme.canvasBg, rail));
			}
			lastKind = "block";
			i += 1;
			continue;
		}

		// List item
		const listMatch = /^(\s*)([-*+]|\d+[.)])\s+(.+)$/.exec(line);
		if (listMatch) {
			const indent = listMatch[1]!.slice(0, 8);
			const bullet = listMatch[2]!;
			const content = listMatch[3]!;
			const lead = `${indent}${paintFg(bullet === "-" || bullet === "*" || bullet === "+" ? "•" : bullet, theme.accentPrimary)} `;
			const leadW = visibleWidth(lead);
			const bodyW = Math.max(1, width - leadW);
			const wrapped = wrapLine(renderTui3InlineMarkdown(content, theme), bodyW);
			const itemWrapped = wrapped.length > 1;
			ensureBlockGap("list", itemWrapped);
			const isLastLine = i === lines.length - 1;
			wrapped.forEach((w, idx) => {
				const prefix = idx === 0 ? lead : " ".repeat(leadW);
				const tailCursor =
					streamingCursor && isLastLine && idx === wrapped.length - 1 && visibleWidth(`${prefix}${w}`) + 2 <= width
						? ` ${streamingCursor}`
						: "";
				out.push(paintSurfaceBand(`${prefix}${w}${tailCursor}`, width, theme.canvasBg));
			});
			lastKind = "list";
			lastListWrapped = itemWrapped;
			i += 1;
			continue;
		}

		// Normal paragraph line
		ensureBlockGap("prose");
		const isLastLine = i === lines.length - 1;
		const rendered = renderTui3InlineMarkdown(line, theme);
		const wrapped = wrapLine(rendered, width);
		wrapped.forEach((w, idx) => {
			const tailCursor =
				streamingCursor && isLastLine && idx === wrapped.length - 1 && visibleWidth(w) + 2 <= width
					? ` ${streamingCursor}`
					: "";
			out.push(paintSurfaceBand(`${w}${tailCursor}`, width, theme.canvasBg));
		});
		lastKind = "prose";
		i += 1;
	}

	if (streamingCursor && (lastKind === "block" || lastKind === "blank")) {
		out.push(paintSurfaceBand(` ${streamingCursor}`, width, theme.canvasBg));
	}
	// Avoid leaving extra trailing blanks at the end of an assistant block.
	while (out.length > 0 && out[out.length - 1] === RESET) out.pop();

	return { out, ranTailHljs, checkpoint: bestCheckpoint };
}

/**
 * Incremental markdown render used by streaming live assistant rows: reuses
 * already-settled prefix blocks/fence chunks and returns the settled line count
 * so the caller can reuse already-padded canvas rows for the prefix.
 */
export function renderTui3MarkdownIncremental(
	raw: string,
	width: number,
	theme: Tui3Theme,
	streamingCursor?: string,
): IncrementalMarkdownResult {
	const stabilized = streamingCursor ? stableStreamingMarkdown(raw) : raw;
	const cleaned = normalizeStrayHtml(stabilized);
	if (!cleaned.trim()) return { lines: [], settledCount: 0, prefixId: 0 };
	const normalized = cleaned.indexOf("\r") === -1 ? cleaned : cleaned.replace(/\r\n/g, "\n");
	const themeSig = `${theme.name}\0${theme.canvasBg}\0${theme.codeBg}\0${theme.textPrimary}\0${theme.hairline}\0${theme.accentPrimary}\0${theme.accentSecondary}\0${theme.accentThinking}\0${theme.inlineCodeBg}\0${theme.inlineCodeFg}`;

	if (normalized.length > 2048) {
		const now = Date.now();
		for (let c = mdStreamCheckpoints.length - 1; c >= 0; c -= 1) {
			const cp = mdStreamCheckpoints[c]!;
			if (cp.width !== width || cp.themeSig !== themeSig) continue;
			if (!normalized.startsWith(cp.settledPrefix)) continue;

			const tail = normalized.slice(cp.settledPrefix.length);
			const initialOut = cp.settledOut.slice();
			const settledCount = cp.settledOut.length;
			const throttleTail =
				Boolean(streamingCursor) &&
				normalized.length > 8_192 &&
				now - cp.lastTailHljsMs < LIVE_TAIL_HLJS_THROTTLE_MS;
			const res = renderMarkdownTail(
				tail,
				width,
				theme,
				streamingCursor,
				initialOut,
				cp.settledLastKind,
				cp.settledLastListWrapped,
				cp.openFence,
				throttleTail,
			);
			if (res.ranTailHljs) cp.lastTailHljsMs = now;
			let nextSettledCount = settledCount;
			if (res.checkpoint) {
				const newPrefix = cp.settledPrefix + res.checkpoint.settledPrefix;
				cp.settledPrefix = newPrefix;
				cp.settledOut = res.checkpoint.settledOut;
				cp.settledLastKind = res.checkpoint.settledLastKind;
				cp.settledLastListWrapped = res.checkpoint.settledLastListWrapped;
				cp.openFence = res.checkpoint.openFence;
				nextSettledCount = cp.settledOut.length;
			}
			return { lines: res.out, settledCount: nextSettledCount, prefixId: cp.prefixId };
		}
	}

	const res = renderMarkdownTail(normalized, width, theme, streamingCursor, [], "blank", false);
	if (res.checkpoint && normalized.length > 2048) {
		const prefixId = nextMdPrefixId++;
		if (mdStreamCheckpoints.length >= 6) mdStreamCheckpoints.shift();
		mdStreamCheckpoints.push({
			width,
			themeSig,
			settledPrefix: res.checkpoint.settledPrefix,
			settledOut: res.checkpoint.settledOut,
			settledLastKind: res.checkpoint.settledLastKind,
			settledLastListWrapped: res.checkpoint.settledLastListWrapped,
			openFence: res.checkpoint.openFence,
			lastTailHljsMs: Date.now(),
			prefixId,
		});
		return { lines: res.out, settledCount: res.checkpoint.settledOut.length, prefixId };
	}
	return { lines: res.out, settledCount: 0, prefixId: 0 };
}

/** Render a markdown body into TUI3 canvas-aligned ANSI lines. */
export function renderTui3Markdown(
	raw: string,
	width: number,
	theme: Tui3Theme,
	streamingCursor?: string,
): string[] {
	return renderTui3MarkdownIncremental(raw, width, theme, streamingCursor).lines;
}
