import { diffWordsWithSpace, structuredPatch } from "diff";
import { stringWidth } from "../termio/stringWidth.ts";
import hljs from "../tui2/hljs-core.ts";
import type { DiffViewerView } from "../tui2/view-state.ts";
import { getGraphemeSegmenter } from "../utils/intl.ts";
import {
	composeSurfaceSpans,
	fitWidth,
	paintFg,
	paintFgBold,
	paintSurfaceBand,
	type StyledSpan,
	sanitizeSurfaceText,
	visibleWidth,
	wrapStyledSpans,
} from "./ansi-compose.ts";
import type { Tui3Theme } from "./theme.ts";

const MAX_TOOL_DIFF_INPUT_CHARS = 80_000;
const SPLIT_MIN_WIDTH = 96;
const SPLIT_EXPLICIT_MIN_WIDTH = 36;
const INLINE_DIFF_COLLAPSED_CAP = 22;
const INLINE_DIFF_EXPANDED_CAP = 90;
const MAX_PAIR_BLOCK = 24;

export interface DiffHighlightRange {
	start: number;
	end: number;
}

export interface ParsedDiffRow {
	kind: "context" | "add" | "del" | "hunk" | "meta";
	oldNo?: number;
	newNo?: number;
	text: string;
	filePath?: string;
}

export interface ParsedDiffFile {
	filePath: string;
	additions: number;
	deletions: number;
	rows: ParsedDiffRow[];
}

const EXT_TO_LANG: Record<string, string> = {
	ts: "typescript",
	mts: "typescript",
	cts: "typescript",
	tsx: "typescript",
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	jsx: "javascript",
	py: "python",
	rs: "rust",
	go: "go",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	json: "json",
	jsonc: "json",
	yml: "yaml",
	yaml: "yaml",
	md: "markdown",
	mdx: "markdown",
	css: "css",
	scss: "scss",
	less: "less",
	html: "xml",
	htm: "xml",
	xml: "xml",
	svg: "xml",
	sql: "sql",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	swift: "swift",
	java: "java",
	kt: "kotlin",
	rb: "ruby",
	php: "php",
	toml: "ini",
	ini: "ini",
	dockerfile: "dockerfile",
};

/** Extract a clean file path from a tool preview string like `src/foo.ts:10-20` or `src/foo.ts`. */
export function extractDiffFilePath(preview: string | undefined): string | undefined {
	if (!preview) return undefined;
	const firstLine = preview.trim().split("\n")[0]?.trim() ?? "";
	if (!firstLine) return undefined;
	const cleaned = firstLine
		.replace(/^["'`]|["'`]$/g, "")
		.replace(/:\d+(?:-\d+)?(?::\d+)?$/, "")
		.replace(/\s+\(.*\)$/, "")
		.trim();
	return cleaned || undefined;
}

/** Detect a highlight.js language identifier from a file path when supported. */
export function detectDiffLanguage(filePath: string | undefined): string | undefined {
	if (!filePath) return undefined;
	const clean = extractDiffFilePath(filePath) ?? filePath;
	const base = clean.split("/").pop()?.toLowerCase() ?? "";
	if (!base) return undefined;
	if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
	if (base === "makefile") return "makefile";
	const dot = base.lastIndexOf(".");
	if (dot < 0 || dot === base.length - 1) return undefined;
	const ext = base.slice(dot + 1);
	const lang = EXT_TO_LANG[ext] ?? ext;
	return hljs.getLanguage(lang) ? lang : undefined;
}

function countNonEmptyLines(text: string): string[] {
	if (!text) return [];
	const lines = text.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

function estimateOmittedEditDelta(oldStr: string, newStr: string): { add: number; del: number } {
	const oldLines = countNonEmptyLines(oldStr);
	const newLines = countNonEmptyLines(newStr);
	const counts = new Map<string, number>();
	for (const line of oldLines) counts.set(line, (counts.get(line) ?? 0) + 1);
	let add = 0;
	for (const line of newLines) {
		const remaining = counts.get(line) ?? 0;
		if (remaining > 0) {
			counts.set(line, remaining - 1);
		} else {
			add += 1;
		}
	}
	let del = 0;
	for (const remaining of counts.values()) del += remaining;
	return { add, del };
}

function formatOmittedToolDiff(name: string, o: Record<string, unknown>, inputSize: number): string {
	let add = 0;
	let del = 0;
	if (name === "Write") {
		const content = typeof o.content === "string" ? o.content : "";
		add = countNonEmptyLines(content).length;
	} else if (name === "Edit") {
		const delta = estimateOmittedEditDelta(
			typeof o.old_string === "string" ? o.old_string : "",
			typeof o.new_string === "string" ? o.new_string : "",
		);
		add = delta.add;
		del = delta.del;
	} else if (name === "MultiEdit" && Array.isArray(o.edits)) {
		for (const rawEdit of o.edits as Record<string, unknown>[]) {
			const delta = estimateOmittedEditDelta(
				typeof rawEdit.old_string === "string" ? rawEdit.old_string : "",
				typeof rawEdit.new_string === "string" ? rawEdit.new_string : "",
			);
			add += delta.add;
			del += delta.del;
		}
	}
	return add > 0 || del > 0
		? `[diff preview omitted: ${inputSize} input characters (+${add} -${del})]`
		: `[diff preview omitted: ${inputSize} input characters]`;
}

/**
 * Build a context-rich unified diff preview from Edit / MultiEdit / Write tool inputs.
 * Preserves 3 context lines and real `@@` hunk markers so diffs read as real code.
 */
export function buildContextToolDiff(name: string, input: unknown): string | undefined {
	const o = (input ?? {}) as Record<string, unknown>;
	const inputSize =
		name === "MultiEdit" && Array.isArray(o.edits)
			? (o.edits as Record<string, unknown>[]).reduce(
					(acc, e) =>
						acc +
						(typeof e.old_string === "string" ? e.old_string.length : 0) +
						(typeof e.new_string === "string" ? e.new_string.length : 0),
					0,
				)
			: (typeof o.old_string === "string" ? o.old_string.length : 0) +
				(typeof o.new_string === "string" ? o.new_string.length : 0) +
				(typeof o.content === "string" ? o.content.length : 0);
	if (inputSize > MAX_TOOL_DIFF_INPUT_CHARS) {
		return formatOmittedToolDiff(name, o, inputSize);
	}

	const formatPatchHunks = (oldStr: string, newStr: string, fileLabel: string): string[] => {
		const patch = structuredPatch(fileLabel, fileLabel, oldStr, newStr, "", "", { context: 3 });
		const out: string[] = [];
		for (const hunk of patch.hunks) {
			out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
			for (const line of hunk.lines) {
				if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
					out.push(line);
				}
			}
		}
		return out;
	};

	const filePath =
		(typeof o.file_path === "string" && o.file_path) ||
		(typeof o.filePath === "string" && o.filePath) ||
		(typeof o.path === "string" && o.path) ||
		"file";

	if (name === "Edit") {
		const oldS = typeof o.old_string === "string" ? o.old_string : "";
		const newS = typeof o.new_string === "string" ? o.new_string : "";
		if (oldS === newS) return undefined;
		const lines = formatPatchHunks(oldS, newS, filePath);
		return lines.length > 0 ? lines.join("\n") : undefined;
	}
	if (name === "MultiEdit" && Array.isArray(o.edits)) {
		const all: string[] = [];
		for (const rawEdit of o.edits as Record<string, unknown>[]) {
			const oldS = typeof rawEdit.old_string === "string" ? rawEdit.old_string : "";
			const newS = typeof rawEdit.new_string === "string" ? rawEdit.new_string : "";
			if (oldS === newS) continue;
			all.push(...formatPatchHunks(oldS, newS, filePath));
		}
		return all.length > 0 ? all.join("\n") : undefined;
	}
	if (name === "Write") {
		const content = typeof o.content === "string" ? o.content : "";
		if (!content) return undefined;
		const lines = content.split("\n");
		if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
		return [
			`@@ -0,0 +1,${lines.length} @@`,
			...lines.map((l) => `+${l}`),
		].join("\n");
	}
	return undefined;
}

function decodeHtmlEntity(entity: string): string | undefined {
	switch (entity) {
		case "amp":
			return "&";
		case "lt":
			return "<";
		case "gt":
			return ">";
		case "quot":
			return '"';
		case "apos":
			return "'";
	}
	if (entity.startsWith("#x") || entity.startsWith("#X")) {
		const cp = Number.parseInt(entity.slice(2), 16);
		return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : undefined;
	}
	if (entity.startsWith("#")) {
		const cp = Number.parseInt(entity.slice(1), 10);
		return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : undefined;
	}
	return undefined;
}

function scopeToColor(scope: string | undefined, theme: Tui3Theme): string | undefined {
	if (!scope) return undefined;
	const exact = scopeColorLookup(scope, theme);
	if (exact) return exact;
	const dot = scope.indexOf(".");
	if (dot > 0) {
		const prefix = scopeColorLookup(scope.slice(0, dot), theme);
		if (prefix) return prefix;
	}
	const dash = scope.indexOf("-");
	if (dash > 0) {
		const prefix = scopeColorLookup(scope.slice(0, dash), theme);
		if (prefix) return prefix;
	}
	return undefined;
}

function scopeColorLookup(scope: string, theme: Tui3Theme): string | undefined {
	const s = theme.syntax;
	switch (scope) {
		case "keyword":
		case "name":
			return s.keyword;
		case "built_in":
		case "class":
		case "type":
			return s.type;
		case "literal":
		case "number":
			return s.number;
		case "regexp":
		case "string":
			return s.string;
		case "comment":
		case "doctag":
			return s.comment;
		case "function":
		case "title":
			return s.function;
		case "attr":
		case "variable":
		case "params":
		case "property":
			return s.variable;
		case "operator":
			return s.operator;
		case "punctuation":
		case "tag":
			return s.punctuation;
		default:
			return undefined;
	}
}

function extractSpanScope(tag: string): string | undefined {
	const m = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
	const val = m?.[1] ?? m?.[2];
	if (!val) return undefined;
	for (const cls of val.split(/\s+/)) {
		if (cls.startsWith("hljs-")) return cls.slice(5);
	}
	return undefined;
}

/** Highlight a multi-line code block into per-line foreground-colored spans. */
export function highlightBlockToSpanLines(
	lines: readonly string[],
	language: string | undefined,
	theme: Tui3Theme,
	fallbackFg: string,
): StyledSpan[][] {
	if (lines.length === 0) return [];
	if (!language || !hljs.getLanguage(language)) {
		return lines.map((text) => [{ text, fg: fallbackFg }]);
	}
	let html: string;
	try {
		html = hljs.highlight(lines.join("\n"), { language, ignoreIllegals: true }).value;
	} catch {
		return lines.map((text) => [{ text, fg: fallbackFg }]);
	}

	const out: StyledSpan[][] = [[]];
	const scopes: Array<string | undefined> = [];
	let buf = "";

	const activeFg = (): string => {
		for (let i = scopes.length - 1; i >= 0; i--) {
			const c = scopeToColor(scopes[i], theme);
			if (c) return c;
		}
		return fallbackFg;
	};

	const flush = () => {
		if (!buf) return;
		const fg = activeFg();
		const parts = buf.split("\n");
		for (let p = 0; p < parts.length; p++) {
			const seg = parts[p]!;
			if (seg.length > 0) {
				out[out.length - 1]!.push({ text: seg, fg });
			}
			if (p < parts.length - 1) {
				out.push([]);
			}
		}
		buf = "";
	};

	let i = 0;
	while (i < html.length) {
		if (html.startsWith("<span", i)) {
			const next = html[i + 5];
			if (next === ">" || next === " " || next === "\t" || next === "\n" || next === "\r") {
				const end = html.indexOf(">", i + 5);
				if (end !== -1) {
					flush();
					scopes.push(extractSpanScope(html.slice(i, end + 1)));
					i = end + 1;
					continue;
				}
			}
		}
		if (html.startsWith("</span>", i)) {
			flush();
			if (scopes.length > 0) scopes.pop();
			i += 7;
			continue;
		}
		if (html[i] === "&") {
			const semi = html.indexOf(";", i + 1);
			if (semi > i && semi - i <= 16) {
				const decoded = decodeHtmlEntity(html.slice(i + 1, semi));
				if (decoded !== undefined) {
					buf += decoded;
					i = semi + 1;
					continue;
				}
			}
		}
		buf += html[i]!;
		i += 1;
	}
	flush();

	while (out.length < lines.length) out.push([]);
	return out.slice(0, lines.length);
}

/** Merge syntax foreground spans with intra-line word-highlight intervals `[start, end)`. */
export function applyWordHighlightsToSpans(
	spans: readonly StyledSpan[],
	ranges: readonly DiffHighlightRange[],
	wordBg: string,
	lineBg: string,
): StyledSpan[] {
	if (ranges.length === 0) {
		return spans.map((s) => ({ ...s, bg: lineBg }));
	}
	const out: StyledSpan[] = [];
	let pos = 0;
	let rangeIdx = 0;

	for (const span of spans) {
		const len = span.text.length;
		if (len === 0) continue;
		const spanEnd = pos + len;
		let cursor = pos;

		while (cursor < spanEnd) {
			while (rangeIdx < ranges.length && ranges[rangeIdx]!.end <= cursor) {
				rangeIdx += 1;
			}
			const r = ranges[rangeIdx];
			if (!r || r.start >= spanEnd) {
				out.push({
					...span,
					text: span.text.slice(cursor - pos),
					bg: lineBg,
				});
				cursor = spanEnd;
			} else if (cursor < r.start) {
				const sliceEnd = Math.min(spanEnd, r.start);
				out.push({
					...span,
					text: span.text.slice(cursor - pos, sliceEnd - pos),
					bg: lineBg,
				});
				cursor = sliceEnd;
			} else {
				const sliceEnd = Math.min(spanEnd, r.end);
				out.push({
					...span,
					text: span.text.slice(cursor - pos, sliceEnd - pos),
					bg: wordBg,
					bold: true,
				});
				cursor = sliceEnd;
			}
		}
		pos = spanEnd;
	}
	return out;
}

/** Compute intra-line changed character intervals for a modified `-` / `+` line pair. */
export function computeIntraLineWordRanges(
	oldLine: string,
	newLine: string,
): { delRanges: DiffHighlightRange[]; addRanges: DiffHighlightRange[] } {
	const delRanges: DiffHighlightRange[] = [];
	const addRanges: DiffHighlightRange[] = [];
	if (!oldLine && !newLine) return { delRanges, addRanges };
	// Guard against giant minified lines freezing diffWordsWithSpace.
	if (oldLine.length > 800 || newLine.length > 800) {
		return { delRanges, addRanges };
	}
	const parts = diffWordsWithSpace(oldLine, newLine);
	let oldPos = 0;
	let newPos = 0;
	for (const part of parts) {
		const len = part.value.length;
		if (part.removed) {
			if (part.value.trim().length > 0) {
				delRanges.push({ start: oldPos, end: oldPos + len });
			}
			oldPos += len;
		} else if (part.added) {
			if (part.value.trim().length > 0) {
				addRanges.push({ start: newPos, end: newPos + len });
			}
			newPos += len;
		} else {
			oldPos += len;
			newPos += len;
		}
	}
	return { delRanges, addRanges };
}

/** Parse either a full git diff or a compact hunk/line diff into structured files. */
export function parseDiffFiles(diffText: string, defaultFilePath?: string): ParsedDiffFile[] {
	const lines = diffText.split(/\r?\n/);
	const files: ParsedDiffFile[] = [];
	let current: ParsedDiffFile | null = null;
	let oldNo = 0;
	let newNo = 0;
	let sawHunk = false;

	const ensureFile = (pathHint?: string): ParsedDiffFile => {
		if (!current) {
			current = {
				filePath: pathHint ?? defaultFilePath ?? "diff",
				additions: 0,
				deletions: 0,
				rows: [],
			};
			files.push(current);
		}
		return current;
	};

	for (const raw of lines) {
		if (raw.startsWith("diff --git ")) {
			const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
			const nextPath = match?.[2] ?? match?.[1] ?? defaultFilePath ?? "file";
			current = { filePath: nextPath, additions: 0, deletions: 0, rows: [] };
			files.push(current);
			oldNo = 0;
			newNo = 0;
			sawHunk = false;
			continue;
		}
		if (raw.startsWith("index ") || raw.startsWith("new file mode") || raw.startsWith("deleted file mode") || raw.startsWith("--- ")) {
			continue;
		}
		if (raw.startsWith("+++ ")) {
			const p = raw.slice(4).trim();
			if (p && p !== "/dev/null") {
				const clean = p.startsWith("b/") ? p.slice(2) : p;
				const f = ensureFile(clean);
				f.filePath = clean;
			}
			continue;
		}
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
		if (hunk) {
			const f = ensureFile();
			oldNo = parseInt(hunk[1]!, 10);
			newNo = parseInt(hunk[2]!, 10);
			sawHunk = true;
			f.rows.push({ kind: "hunk", text: sanitizeSurfaceText(raw) });
			continue;
		}
		if (raw.startsWith("\\ No newline")) continue;
		const f = ensureFile();
		if (raw.startsWith("+")) {
			f.additions += 1;
			f.rows.push({
				kind: "add",
				newNo: sawHunk ? newNo++ : undefined,
				text: sanitizeSurfaceText(raw.slice(1)),
			});
		} else if (raw.startsWith("-")) {
			f.deletions += 1;
			f.rows.push({
				kind: "del",
				oldNo: sawHunk ? oldNo++ : undefined,
				text: sanitizeSurfaceText(raw.slice(1)),
			});
		} else {
			const body = raw.startsWith(" ") ? raw.slice(1) : raw;
			f.rows.push({
				kind: "context",
				oldNo: sawHunk ? oldNo++ : undefined,
				newNo: sawHunk ? newNo++ : undefined,
				text: sanitizeSurfaceText(body),
			});
		}
	}

	return files;
}

interface PairedSplitRow {
	left?: { row: ParsedDiffRow; spans: StyledSpan[] };
	right?: { row: ParsedDiffRow; spans: StyledSpan[] };
	hunkHeader?: string;
}

interface StyledDiffRow {
	row: ParsedDiffRow;
	spans: StyledSpan[];
}

function lineSimilarity(a: string, b: string): number {
	const ta = a.trim();
	const tb = b.trim();
	if (!ta || !tb) return 0;
	if (ta === tb) return 1;
	const maxLen = Math.max(ta.length, tb.length);
	let common = 0;
	const minLen = Math.min(ta.length, tb.length);
	while (common < minLen && ta[common] === tb[common]) common++;
	let tail = 0;
	while (tail < minLen - common && ta[ta.length - 1 - tail] === tb[tb.length - 1 - tail]) tail++;
	return (common + tail) / maxLen;
}

function buildStyledDiffFile(
	file: ParsedDiffFile,
	theme: Tui3Theme,
): { unified: StyledDiffRow[]; split: PairedSplitRow[]; hasDeletions: boolean; hasContext: boolean } {
	const lang = detectDiffLanguage(file.filePath);

	// Collect old-side and new-side line indices so syntax highlighting understands
	// multi-line constructs across context + changes on each side.
	const oldTexts: string[] = [];
	const oldMap = new Map<number, number>();
	const newTexts: string[] = [];
	const newMap = new Map<number, number>();

	for (let idx = 0; idx < file.rows.length; idx++) {
		const row = file.rows[idx]!;
		if (row.kind === "del" || row.kind === "context") {
			oldMap.set(idx, oldTexts.length);
			oldTexts.push(row.text);
		}
		if (row.kind === "add" || row.kind === "context") {
			newMap.set(idx, newTexts.length);
			newTexts.push(row.text);
		}
	}

	const oldSyntax = highlightBlockToSpanLines(oldTexts, lang, theme, theme.textPrimary);
	const newSyntax = highlightBlockToSpanLines(newTexts, lang, theme, theme.textPrimary);

	const delWordRanges = new Map<number, DiffHighlightRange[]>();
	const addWordRanges = new Map<number, DiffHighlightRange[]>();

	// Pair contiguous del/add runs for intra-line word diff highlights.
	let idx = 0;
	while (idx < file.rows.length) {
		if (file.rows[idx]!.kind !== "del") {
			idx += 1;
			continue;
		}
		const delIndices: number[] = [];
		while (idx < file.rows.length && file.rows[idx]!.kind === "del") {
			delIndices.push(idx++);
		}
		const addIndices: number[] = [];
		while (idx < file.rows.length && file.rows[idx]!.kind === "add") {
			addIndices.push(idx++);
		}
		if (addIndices.length === 0) continue;

		if (delIndices.length === addIndices.length && delIndices.length <= MAX_PAIR_BLOCK) {
			for (let k = 0; k < delIndices.length; k++) {
				const di = delIndices[k]!;
				const ai = addIndices[k]!;
				const { delRanges, addRanges } = computeIntraLineWordRanges(
					file.rows[di]!.text,
					file.rows[ai]!.text,
				);
				delWordRanges.set(di, delRanges);
				addWordRanges.set(ai, addRanges);
			}
		} else if (delIndices.length <= MAX_PAIR_BLOCK && addIndices.length <= MAX_PAIR_BLOCK) {
			const pairCount = Math.min(delIndices.length, addIndices.length);
			for (let k = 0; k < pairCount; k++) {
				const di = delIndices[k]!;
				const ai = addIndices[k]!;
				if (lineSimilarity(file.rows[di]!.text, file.rows[ai]!.text) >= 0.28) {
					const { delRanges, addRanges } = computeIntraLineWordRanges(
						file.rows[di]!.text,
						file.rows[ai]!.text,
					);
					delWordRanges.set(di, delRanges);
					addWordRanges.set(ai, addRanges);
				}
			}
		}
	}

	const unified: StyledDiffRow[] = [];
	const split: PairedSplitRow[] = [];
	let hasDeletions = false;
	let hasContext = false;

	let cursor = 0;
	while (cursor < file.rows.length) {
		const row = file.rows[cursor]!;
		if (row.kind === "hunk") {
			unified.push({ row, spans: [{ text: row.text, fg: theme.diffHunkHeader }] });
			split.push({ hunkHeader: row.text });
			cursor += 1;
			continue;
		}
		if (row.kind === "context") {
			hasContext = true;
			const baseSpans = newSyntax[newMap.get(cursor)!] ?? [{ text: row.text, fg: theme.textSecondary }];
			const dimmed = baseSpans.map((s) => ({
				...s,
				fg: s.fg === theme.textPrimary ? theme.textSecondary : s.fg,
				bg: theme.diffContextBg,
			}));
			unified.push({ row, spans: dimmed });
			split.push({
				left: { row, spans: dimmed },
				right: { row, spans: dimmed },
			});
			cursor += 1;
			continue;
		}
		if (row.kind === "del") {
			hasDeletions = true;
			const dels: StyledDiffRow[] = [];
			while (cursor < file.rows.length && file.rows[cursor]!.kind === "del") {
				const dRow = file.rows[cursor]!;
				const rawSpans = oldSyntax[oldMap.get(cursor)!] ?? [{ text: dRow.text, fg: theme.textPrimary }];
				const styledSpans = applyWordHighlightsToSpans(
					rawSpans,
					delWordRanges.get(cursor) ?? [],
					theme.diffDelWordBg,
					theme.diffDelLineBg,
				);
				const item = { row: dRow, spans: styledSpans };
				dels.push(item);
				unified.push(item);
				cursor += 1;
			}
			const adds: StyledDiffRow[] = [];
			while (cursor < file.rows.length && file.rows[cursor]!.kind === "add") {
				const aRow = file.rows[cursor]!;
				const rawSpans = newSyntax[newMap.get(cursor)!] ?? [{ text: aRow.text, fg: theme.textPrimary }];
				const styledSpans = applyWordHighlightsToSpans(
					rawSpans,
					addWordRanges.get(cursor) ?? [],
					theme.diffAddWordBg,
					theme.diffAddLineBg,
				);
				const item = { row: aRow, spans: styledSpans };
				adds.push(item);
				unified.push(item);
				cursor += 1;
			}
			const maxRows = Math.max(dels.length, adds.length);
			for (let k = 0; k < maxRows; k++) {
				split.push({ left: dels[k], right: adds[k] });
			}
			continue;
		}
		if (row.kind === "add") {
			const rawSpans = newSyntax[newMap.get(cursor)!] ?? [{ text: row.text, fg: theme.textPrimary }];
			const styledSpans = applyWordHighlightsToSpans(
				rawSpans,
				addWordRanges.get(cursor) ?? [],
				theme.diffAddWordBg,
				theme.diffAddLineBg,
			);
			const item = { row, spans: styledSpans };
			unified.push(item);
			split.push({ right: item });
			cursor += 1;
			continue;
		}
		cursor += 1;
	}

	return { unified, split, hasDeletions, hasContext };
}

function renderUnifiedDiffRows(
	item: StyledDiffRow,
	width: number,
	theme: Tui3Theme,
): string[] {
	const { row, spans } = item;
	if (row.kind === "hunk") {
		const hunkText = ` ${row.text}`;
		return [
			paintSurfaceBand(
				paintFg(hunkText, theme.diffHunkHeader),
				width,
				theme.panelBg,
			),
		];
	}
	const oldStr = row.oldNo !== undefined ? String(row.oldNo).padStart(4) : "    ";
	const newStr = row.newNo !== undefined ? String(row.newNo).padStart(4) : "    ";
	const gutterBg =
		row.kind === "add"
			? theme.diffAddGutterBg
			: row.kind === "del"
				? theme.diffDelGutterBg
				: theme.diffContextBg;
	const lineBg =
		row.kind === "add"
			? theme.diffAddLineBg
			: row.kind === "del"
				? theme.diffDelLineBg
				: theme.diffContextBg;
	const sign = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
	const signColor =
		row.kind === "add"
			? theme.diffAddSign
			: row.kind === "del"
				? theme.diffDelSign
				: theme.textDim;

	const numText = row.kind === "add" ? `     ${newStr} ` : row.kind === "del" ? ` ${oldStr}     ` : ` ${oldStr} ${newStr} `;
	const prefixFirst: StyledSpan[] = [
		{ text: numText, fg: theme.diffLineNumber, bg: gutterBg },
		{ text: `${sign} `, fg: signColor, bg: lineBg, bold: row.kind !== "context" },
	];
	const prefixRest: StyledSpan[] = [
		{ text: " ".repeat(numText.length), fg: theme.diffLineNumber, bg: gutterBg },
		{ text: "  ", fg: signColor, bg: lineBg },
	];
	return wrapStyledSpans(spans, lineBg, width, { prefixFirst, prefixRest });
}

function renderSplitCellRows(
	cell: { row: ParsedDiffRow; spans: StyledSpan[] } | undefined,
	side: "left" | "right",
	colWidth: number,
	theme: Tui3Theme,
): string[] {
	const compact = colWidth < 38;
	if (!cell) {
		return [
			composeSurfaceSpans(
				[{ text: compact ? " ··" : "  ··", fg: theme.textDim, bg: theme.panelBg }],
				theme.panelBg,
				colWidth,
			),
		];
	}
	const { row, spans } = cell;
	const no = side === "left" ? row.oldNo : row.newNo;
	const noPad = compact ? 2 : 4;
	const noStr = no !== undefined ? String(no).padStart(noPad) : " ".repeat(noPad);
	const gutterBg =
		row.kind === "add"
			? theme.diffAddGutterBg
			: row.kind === "del"
				? theme.diffDelGutterBg
				: theme.diffContextBg;
	const lineBg =
		row.kind === "add"
			? theme.diffAddLineBg
			: row.kind === "del"
				? theme.diffDelLineBg
				: theme.diffContextBg;
	const sign = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
	const signColor =
		row.kind === "add"
			? theme.diffAddSign
			: row.kind === "del"
				? theme.diffDelSign
				: theme.textDim;

	const prefixFirst: StyledSpan[] = [
		{ text: `${noStr} `, fg: theme.diffLineNumber, bg: gutterBg },
		{ text: `${sign} `, fg: signColor, bg: lineBg, bold: row.kind !== "context" },
	];
	const prefixRest: StyledSpan[] = [
		{ text: " ".repeat(noStr.length + 1), fg: theme.diffLineNumber, bg: gutterBg },
		{ text: "  ", fg: signColor, bg: lineBg },
	];
	return wrapStyledSpans(spans, lineBg, colWidth, { prefixFirst, prefixRest });
}

function splitCellLineBg(
	cell: { row: ParsedDiffRow; spans: StyledSpan[] } | undefined,
	theme: Tui3Theme,
): string {
	if (!cell) return theme.panelBg;
	if (cell.row.kind === "add") return theme.diffAddLineBg;
	if (cell.row.kind === "del") return theme.diffDelLineBg;
	return theme.diffContextBg;
}

function renderSplitDiffRows(
	pair: PairedSplitRow,
	width: number,
	theme: Tui3Theme,
): string[] {
	if (pair.hunkHeader) {
		return [
			paintSurfaceBand(
				paintFg(` ${pair.hunkHeader}`, theme.diffHunkHeader),
				width,
				theme.panelBg,
			),
		];
	}
	const leftW = Math.floor((width - 1) / 2);
	const rightW = Math.max(1, width - 1 - leftW);
	const leftLines = renderSplitCellRows(pair.left, "left", leftW, theme);
	const rightLines = renderSplitCellRows(pair.right, "right", rightW, theme);
	const divider = composeSurfaceSpans([{ text: "│", fg: theme.hairline, bg: theme.panelBg }], theme.panelBg, 1);
	const emptyLeft = composeSurfaceSpans([], splitCellLineBg(pair.left, theme), leftW);
	const emptyRight = composeSurfaceSpans([], splitCellLineBg(pair.right, theme), rightW);
	const rowCount = Math.max(leftLines.length, rightLines.length);
	const out: string[] = [];
	for (let i = 0; i < rowCount; i += 1) {
		out.push(`${leftLines[i] ?? emptyLeft}${divider}${rightLines[i] ?? emptyRight}`);
	}
	return out;
}

const inlineDiffCache = new Map<string, string[]>();
const DIFF_CACHE_MAX = 160;
const diffLayoutByKey = new Map<string, "split" | "unified">();
const DIFF_LAYOUT_CACHE_MAX = 500;
let lastAutoDiffMode: "split" | "unified" | null = null;

const DIFF_VIEWER_CHUNK_ROWS = 128;
const DIFF_VIEWER_CONTEXT_OVERLAP = 16;
const DIFF_VIEWER_CACHE_MAX = 6;

interface StructuralSplitEntry {
	left?: ParsedDiffRow;
	right?: ParsedDiffRow;
	hunkHeader?: string;
}

interface StructuralDiffFile {
	file: ParsedDiffFile;
	lang: string | undefined;
	hasDeletions: boolean;
	hasContext: boolean;
	split: StructuralSplitEntry[];
	/** Maps each `split` entry index to `[startRowIdx, endRowIdx)` in `file.rows`. */
	splitToFileRange: Uint32Array;
}

interface ViewerThemeChunkCache {
	/** Keyed by `${chunkStart}:${chunkEnd}` -> styled unified rows for `[chunkStart, chunkEnd)`. */
	unifiedChunks: Map<string, StyledDiffRow[]>;
	/** Keyed by `${chunkStart}:${chunkEnd}` -> styled split pairs for `[chunkStart, chunkEnd)`. */
	splitChunks: Map<string, PairedSplitRow[]>;
}

interface ViewerLayoutEntry {
	totalBodyLines: number;
	fileStarts: Uint32Array;
	fileEnds: Uint32Array;
	hasHeader: Uint8Array;
	rowStarts: Uint32Array[];
}

interface CachedDiffViewerDoc {
	diff: string;
	files: ParsedDiffFile[];
	structural: StructuralDiffFile[];
	totalAdd: number;
	totalDel: number;
	themeChunks: Map<string, ViewerThemeChunkCache[]>;
	layouts: Map<string, ViewerLayoutEntry>;
	renderedByThemeLayout: Map<string, Map<number, string[]>[]>;
}

const diffViewerDocCache = new Map<string, CachedDiffViewerDoc>();
let lastDiffViewerDoc: CachedDiffViewerDoc | null = null;

export type Tui3DiffMode = "auto" | "split" | "unified";

export function clearTui3DiffCache(): void {
	inlineDiffCache.clear();
	diffLayoutByKey.clear();
	diffViewerDocCache.clear();
	lastDiffViewerDoc = null;
	lastAutoDiffMode = null;
}

function isPrintableAscii(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if (c < 0x20 || c >= 0x7f) return false;
	}
	return true;
}

function countWrappedLines(text: string, bodyW: number): number {
	if (!text) return 1;
	const safeBodyW = Math.max(1, bodyW);
	const threshold = Math.floor((safeBodyW + 1) / 2);

	if (isPrintableAscii(text)) {
		const len = text.length;
		if (len <= safeBodyW) return 1;
		let lines = 1;
		let col = 0;
		let breakIdx = -1;
		let breakCol = -1;
		for (let i = 0; i < len; i += 1) {
			const isSp = text.charCodeAt(i) === 0x20;
			if (col > 0 && col + 1 > safeBodyW) {
				lines += 1;
				if (isSp) {
					col = 0;
					breakIdx = -1;
					breakCol = -1;
					continue;
				}
				if (breakCol > 0 && breakCol >= threshold) {
					let nextStart = breakIdx;
					while (nextStart < i && text.charCodeAt(nextStart) === 0x20) nextStart += 1;
					col = i - nextStart;
					const sp = text.lastIndexOf(" ", i - 1);
					if (sp >= nextStart) {
						breakIdx = sp;
						breakCol = sp - nextStart;
					} else {
						breakIdx = -1;
						breakCol = -1;
					}
				} else {
					col = 0;
					breakIdx = -1;
					breakCol = -1;
				}
			}
			if (isSp) {
				breakIdx = i;
				breakCol = col;
			}
			col += 1;
		}
		return lines;
	}

	const units: { isSpace: boolean; w: number }[] = [];
	for (const { segment: g } of getGraphemeSegmenter().segment(text)) {
		const w = g.length === 1 && g.charCodeAt(0) >= 0x20 && g.charCodeAt(0) < 0x7f ? 1 : stringWidth(g);
		units.push({ isSpace: g === " ", w });
	}
	if (units.length === 0) return 1;
	let lines = 1;
	let col = 0;
	let breakIdx = -1;
	let breakCol = -1;
	for (let i = 0; i < units.length; i += 1) {
		const u = units[i]!;
		if (col > 0 && col + u.w > safeBodyW) {
			lines += 1;
			if (u.isSpace) {
				col = 0;
				breakIdx = -1;
				breakCol = -1;
				continue;
			}
			if (breakCol > 0 && breakCol >= threshold) {
				let nextStart = breakIdx;
				while (nextStart < i && units[nextStart]!.isSpace) nextStart += 1;
				col = 0;
				breakIdx = -1;
				breakCol = -1;
				for (let j = nextStart; j < i; j += 1) {
					if (units[j]!.isSpace) {
						breakIdx = j;
						breakCol = col;
					}
					col += units[j]!.w;
				}
			} else {
				col = 0;
				breakIdx = -1;
				breakCol = -1;
			}
		}
		if (u.isSpace) {
			breakIdx = i;
			breakCol = col;
		}
		col += u.w;
	}
	return lines;
}

function buildStructuralDiffFile(file: ParsedDiffFile): StructuralDiffFile {
	const lang = detectDiffLanguage(file.filePath);
	const split: StructuralSplitEntry[] = [];
	const rangePairs: number[] = [];
	let hasDeletions = false;
	let hasContext = false;

	let cursor = 0;
	while (cursor < file.rows.length) {
		const row = file.rows[cursor]!;
		if (row.kind === "hunk") {
			split.push({ hunkHeader: row.text });
			rangePairs.push(cursor, cursor + 1);
			cursor += 1;
			continue;
		}
		if (row.kind === "context") {
			hasContext = true;
			split.push({ left: row, right: row });
			rangePairs.push(cursor, cursor + 1);
			cursor += 1;
			continue;
		}
		if (row.kind === "del") {
			hasDeletions = true;
			const delStart = cursor;
			const dels: ParsedDiffRow[] = [];
			while (cursor < file.rows.length && file.rows[cursor]!.kind === "del") {
				dels.push(file.rows[cursor]!);
				cursor += 1;
			}
			const adds: ParsedDiffRow[] = [];
			while (cursor < file.rows.length && file.rows[cursor]!.kind === "add") {
				adds.push(file.rows[cursor]!);
				cursor += 1;
			}
			const blockEnd = cursor;
			const maxRows = Math.max(dels.length, adds.length);
			for (let k = 0; k < maxRows; k += 1) {
				split.push({ left: dels[k], right: adds[k] });
				rangePairs.push(delStart, blockEnd);
			}
			continue;
		}
		if (row.kind === "add") {
			split.push({ right: row });
			rangePairs.push(cursor, cursor + 1);
			cursor += 1;
			continue;
		}
		cursor += 1;
	}

	return {
		file,
		lang,
		hasDeletions,
		hasContext,
		split,
		splitToFileRange: Uint32Array.from(rangePairs),
	};
}

function styleDiffFileSlice(
	sf: StructuralDiffFile,
	fileRowStart: number,
	fileRowEnd: number,
	theme: Tui3Theme,
): { unified: StyledDiffRow[]; split: PairedSplitRow[] } {
	const rows = sf.file.rows;
	let ctxStart = Math.max(0, fileRowStart - DIFF_VIEWER_CONTEXT_OVERLAP);
	let ctxEnd = Math.min(rows.length, fileRowEnd);
	// Expand backward/forward so del/add runs at the boundary are never split mid-pair.
	while (ctxStart > 0 && (rows[ctxStart]!.kind === "add" || rows[ctxStart]!.kind === "del")) {
		ctxStart -= 1;
	}
	if (ctxStart > 0 && rows[ctxStart - 1]!.kind === "del" && rows[ctxStart]!.kind === "add") {
		while (ctxStart > 0 && rows[ctxStart - 1]!.kind === "del") ctxStart -= 1;
	}
	while (ctxEnd < rows.length && (rows[ctxEnd]!.kind === "add" || rows[ctxEnd]!.kind === "del")) {
		ctxEnd += 1;
	}

	const oldTexts: string[] = [];
	const oldMap = new Map<number, number>();
	const newTexts: string[] = [];
	const newMap = new Map<number, number>();

	for (let idx = ctxStart; idx < ctxEnd; idx += 1) {
		const row = rows[idx]!;
		if (row.kind === "del" || row.kind === "context") {
			oldMap.set(idx, oldTexts.length);
			oldTexts.push(row.text);
		}
		if (row.kind === "add" || row.kind === "context") {
			newMap.set(idx, newTexts.length);
			newTexts.push(row.text);
		}
	}

	const oldSyntax = highlightBlockToSpanLines(oldTexts, sf.lang, theme, theme.textPrimary);
	const newSyntax = highlightBlockToSpanLines(newTexts, sf.lang, theme, theme.textPrimary);

	const delWordRanges = new Map<number, DiffHighlightRange[]>();
	const addWordRanges = new Map<number, DiffHighlightRange[]>();

	let idx = ctxStart;
	while (idx < ctxEnd) {
		if (rows[idx]!.kind !== "del") {
			idx += 1;
			continue;
		}
		const delIndices: number[] = [];
		while (idx < ctxEnd && rows[idx]!.kind === "del") delIndices.push(idx++);
		const addIndices: number[] = [];
		while (idx < ctxEnd && rows[idx]!.kind === "add") addIndices.push(idx++);
		if (addIndices.length === 0) continue;

		if (delIndices.length === addIndices.length && delIndices.length <= MAX_PAIR_BLOCK) {
			for (let k = 0; k < delIndices.length; k += 1) {
				const di = delIndices[k]!;
				const ai = addIndices[k]!;
				const { delRanges, addRanges } = computeIntraLineWordRanges(rows[di]!.text, rows[ai]!.text);
				delWordRanges.set(di, delRanges);
				addWordRanges.set(ai, addRanges);
			}
		} else if (delIndices.length <= MAX_PAIR_BLOCK && addIndices.length <= MAX_PAIR_BLOCK) {
			const pairCount = Math.min(delIndices.length, addIndices.length);
			for (let k = 0; k < pairCount; k += 1) {
				const di = delIndices[k]!;
				const ai = addIndices[k]!;
				if (lineSimilarity(rows[di]!.text, rows[ai]!.text) >= 0.28) {
					const { delRanges, addRanges } = computeIntraLineWordRanges(rows[di]!.text, rows[ai]!.text);
					delWordRanges.set(di, delRanges);
					addWordRanges.set(ai, addRanges);
				}
			}
		}
	}

	const unified: StyledDiffRow[] = [];
	const split: PairedSplitRow[] = [];
	let cursor = ctxStart;
	while (cursor < ctxEnd) {
		const row = rows[cursor]!;
		const inWindow = cursor >= fileRowStart && cursor < fileRowEnd;
		if (row.kind === "hunk") {
			if (inWindow) {
				unified.push({ row, spans: [{ text: row.text, fg: theme.diffHunkHeader }] });
				split.push({ hunkHeader: row.text });
			}
			cursor += 1;
			continue;
		}
		if (row.kind === "context") {
			if (inWindow) {
				const baseSpans = newSyntax[newMap.get(cursor)!] ?? [{ text: row.text, fg: theme.textSecondary }];
				const dimmed = baseSpans.map((s) => ({
					...s,
					fg: s.fg === theme.textPrimary ? theme.textSecondary : s.fg,
					bg: theme.diffContextBg,
				}));
				unified.push({ row, spans: dimmed });
				split.push({ left: { row, spans: dimmed }, right: { row, spans: dimmed } });
			}
			cursor += 1;
			continue;
		}
		if (row.kind === "del") {
			const dels: StyledDiffRow[] = [];
			while (cursor < ctxEnd && rows[cursor]!.kind === "del") {
				const dRow = rows[cursor]!;
				const dIn = cursor >= fileRowStart && cursor < fileRowEnd;
				const rawSpans = oldSyntax[oldMap.get(cursor)!] ?? [{ text: dRow.text, fg: theme.textPrimary }];
				const styledSpans = applyWordHighlightsToSpans(
					rawSpans,
					delWordRanges.get(cursor) ?? [],
					theme.diffDelWordBg,
					theme.diffDelLineBg,
				);
				const item = { row: dRow, spans: styledSpans };
				dels.push(item);
				if (dIn) unified.push(item);
				cursor += 1;
			}
			const adds: StyledDiffRow[] = [];
			while (cursor < ctxEnd && rows[cursor]!.kind === "add") {
				const aRow = rows[cursor]!;
				const aIn = cursor >= fileRowStart && cursor < fileRowEnd;
				const rawSpans = newSyntax[newMap.get(cursor)!] ?? [{ text: aRow.text, fg: theme.textPrimary }];
				const styledSpans = applyWordHighlightsToSpans(
					rawSpans,
					addWordRanges.get(cursor) ?? [],
					theme.diffAddWordBg,
					theme.diffAddLineBg,
				);
				const item = { row: aRow, spans: styledSpans };
				adds.push(item);
				if (aIn) unified.push(item);
				cursor += 1;
			}
			if (inWindow) {
				const maxRows = Math.max(dels.length, adds.length);
				for (let k = 0; k < maxRows; k += 1) {
					split.push({ left: dels[k], right: adds[k] });
				}
			}
			continue;
		}
		if (row.kind === "add") {
			if (inWindow) {
				const rawSpans = newSyntax[newMap.get(cursor)!] ?? [{ text: row.text, fg: theme.textPrimary }];
				const styledSpans = applyWordHighlightsToSpans(
					rawSpans,
					addWordRanges.get(cursor) ?? [],
					theme.diffAddWordBg,
					theme.diffAddLineBg,
				);
				const item = { row, spans: styledSpans };
				unified.push(item);
				split.push({ right: item });
			}
			cursor += 1;
			continue;
		}
		cursor += 1;
	}

	return { unified, split };
}

function getDiffViewerDoc(diff: string): CachedDiffViewerDoc {
	if (lastDiffViewerDoc && lastDiffViewerDoc.diff === diff) {
		return lastDiffViewerDoc;
	}
	let doc = diffViewerDocCache.get(diff);
	if (!doc) {
		const files = parseDiffFiles(diff);
		const structural = files.map(buildStructuralDiffFile);
		let totalAdd = 0;
		let totalDel = 0;
		for (const f of files) {
			totalAdd += f.additions;
			totalDel += f.deletions;
		}
		doc = {
			diff,
			files,
			structural,
			totalAdd,
			totalDel,
			themeChunks: new Map(),
			layouts: new Map(),
			renderedByThemeLayout: new Map(),
		};
		if (diffViewerDocCache.size >= DIFF_VIEWER_CACHE_MAX) {
			const oldest = diffViewerDocCache.keys().next().value;
			if (oldest !== undefined) diffViewerDocCache.delete(oldest);
		}
		diffViewerDocCache.set(diff, doc);
	}
	lastDiffViewerDoc = doc;
	return doc;
}

function getViewerThemeChunks(doc: CachedDiffViewerDoc, themeName: string): ViewerThemeChunkCache[] {
	let arr = doc.themeChunks.get(themeName);
	if (!arr) {
		arr = doc.structural.map(() => ({
			unifiedChunks: new Map(),
			splitChunks: new Map(),
		}));
		doc.themeChunks.set(themeName, arr);
	}
	return arr;
}

function getViewerRenderedRows(
	doc: CachedDiffViewerDoc,
	themeName: string,
	safeW: number,
	activeMode: "split" | "unified",
): Map<number, string[]>[] {
	const key = `${themeName}:${safeW}:${activeMode}`;
	let arr = doc.renderedByThemeLayout.get(key);
	if (!arr) {
		arr = doc.structural.map(() => new Map());
		if (doc.renderedByThemeLayout.size >= 12) {
			const oldest = doc.renderedByThemeLayout.keys().next().value;
			if (oldest !== undefined) doc.renderedByThemeLayout.delete(oldest);
		}
		doc.renderedByThemeLayout.set(key, arr);
	}
	return arr;
}

function getViewerLayout(doc: CachedDiffViewerDoc, safeW: number, activeMode: "split" | "unified"): ViewerLayoutEntry {
	const key = `${safeW}:${activeMode}`;
	const cached = doc.layouts.get(key);
	if (cached) return cached;

	const nFiles = doc.structural.length;
	const fileStarts = new Uint32Array(nFiles);
	const fileEnds = new Uint32Array(nFiles);
	const hasHeader = new Uint8Array(nFiles);
	const rowStarts: Uint32Array[] = new Array(nFiles);

	const leftW = Math.floor((safeW - 1) / 2);
	const rightW = Math.max(1, safeW - 1 - leftW);
	const leftBodyW = Math.max(1, leftW - ((leftW < 38 ? 2 : 4) + 3));
	const rightBodyW = Math.max(1, rightW - ((rightW < 38 ? 2 : 4) + 3));

	let totalBodyLines = 0;
	for (let fi = 0; fi < nFiles; fi += 1) {
		const sf = doc.structural[fi]!;
		const file = sf.file;
		fileStarts[fi] = totalBodyLines;
		const title = Boolean(file.filePath && file.filePath !== "diff");
		hasHeader[fi] = title ? 1 : 0;
		if (title) totalBodyLines += 1;

		const useSplit = activeMode === "split" && (sf.hasDeletions || sf.hasContext);
		if (useSplit) {
			const count = sf.split.length;
			const starts = new Uint32Array(count);
			for (let ri = 0; ri < count; ri += 1) {
				starts[ri] = totalBodyLines;
				const pair = sf.split[ri]!;
				if (pair.hunkHeader) {
					totalBodyLines += 1;
				} else {
					const lh = pair.left ? countWrappedLines(pair.left.text, leftBodyW) : 1;
					const rh = pair.right ? countWrappedLines(pair.right.text, rightBodyW) : 1;
					totalBodyLines += lh > rh ? lh : rh;
				}
			}
			rowStarts[fi] = starts;
		} else {
			const rows = file.rows;
			const count = rows.length;
			const starts = new Uint32Array(count);
			for (let ri = 0; ri < count; ri += 1) {
				starts[ri] = totalBodyLines;
				const r = rows[ri]!;
				if (r.kind === "hunk") {
					totalBodyLines += 1;
				} else {
					const prefixW = (r.kind === "context" ? 11 : 10) + 2;
					totalBodyLines += countWrappedLines(r.text, Math.max(1, safeW - prefixW));
				}
			}
			rowStarts[fi] = starts;
		}

		// Trailing blank line per file
		totalBodyLines += 1;
		fileEnds[fi] = totalBodyLines;
	}

	const entry: ViewerLayoutEntry = {
		totalBodyLines,
		fileStarts,
		fileEnds,
		hasHeader,
		rowStarts,
	};
	if (doc.layouts.size >= 8) {
		const oldest = doc.layouts.keys().next().value;
		if (oldest !== undefined) doc.layouts.delete(oldest);
	}
	doc.layouts.set(key, entry);
	return entry;
}

function getStyledUnifiedRow(
	sf: StructuralDiffFile,
	chunkCache: ViewerThemeChunkCache,
	rowIdx: number,
	theme: Tui3Theme,
): StyledDiffRow {
	const cStart = Math.floor(rowIdx / DIFF_VIEWER_CHUNK_ROWS) * DIFF_VIEWER_CHUNK_ROWS;
	const cEnd = Math.min(sf.file.rows.length, cStart + DIFF_VIEWER_CHUNK_ROWS);
	const key = `${cStart}:${cEnd}`;
	let chunk = chunkCache.unifiedChunks.get(key);
	if (!chunk) {
		chunk = styleDiffFileSlice(sf, cStart, cEnd, theme).unified;
		chunkCache.unifiedChunks.set(key, chunk);
	}
	return chunk[rowIdx - cStart]!;
}

function getStyledSplitPair(
	sf: StructuralDiffFile,
	chunkCache: ViewerThemeChunkCache,
	splitIdx: number,
	theme: Tui3Theme,
): PairedSplitRow {
	// Find the chunk in `sf.split` aligned to file.rows boundaries via splitToFileRange
	const fileRowStart = sf.splitToFileRange[splitIdx * 2]!;
	const cStartRow = Math.floor(fileRowStart / DIFF_VIEWER_CHUNK_ROWS) * DIFF_VIEWER_CHUNK_ROWS;
	// Snap cStartRow backward if it lands inside an `add` or `del` run
	let snappedStartRow = cStartRow;
	while (snappedStartRow > 0 && (sf.file.rows[snappedStartRow]!.kind === "add" || sf.file.rows[snappedStartRow]!.kind === "del")) {
		snappedStartRow -= 1;
	}
	if (
		snappedStartRow > 0 &&
		sf.file.rows[snappedStartRow - 1]!.kind === "del" &&
		sf.file.rows[snappedStartRow]!.kind === "add"
	) {
		while (snappedStartRow > 0 && sf.file.rows[snappedStartRow - 1]!.kind === "del") {
			snappedStartRow -= 1;
		}
	}
	let snappedEndRow = Math.min(sf.file.rows.length, snappedStartRow + DIFF_VIEWER_CHUNK_ROWS);
	while (snappedEndRow < sf.file.rows.length && (sf.file.rows[snappedEndRow]!.kind === "add" || sf.file.rows[snappedEndRow]!.kind === "del")) {
		snappedEndRow += 1;
	}
	// If splitIdx belongs to a giant single del/add block past snappedEndRow, extend to include it
	const fileRowEnd = sf.splitToFileRange[splitIdx * 2 + 1]!;
	if (fileRowEnd > snappedEndRow) snappedEndRow = fileRowEnd;

	const key = `${snappedStartRow}:${snappedEndRow}`;
	let chunk = chunkCache.splitChunks.get(key);
	if (!chunk) {
		chunk = styleDiffFileSlice(sf, snappedStartRow, snappedEndRow, theme).split;
		chunkCache.splitChunks.set(key, chunk);
	}
	// Locate first split index whose fileRowStart >= snappedStartRow
	let lo = 0;
	let hi = sf.split.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (sf.splitToFileRange[mid * 2]! < snappedStartRow) lo = mid + 1;
		else hi = mid;
	}
	return chunk[splitIdx - lo]!;
}

/**
 * Pick split vs unified 50/50 per diff card and keep that choice stable across ticks.
 * When using the default runtime RNG (`Math.random`), cards strictly alternate 50/50
 * after an initial coin flip so consecutive edits never streak on a single style.
 */
export function resolveRandomDiffMode(
	rowKey: string,
	rng: () => number = Math.random,
): "split" | "unified" {
	const existing = diffLayoutByKey.get(rowKey);
	if (existing) return existing;
	let picked: "split" | "unified";
	if (rng === Math.random) {
		if (lastAutoDiffMode === null) {
			picked = rng() < 0.5 ? "split" : "unified";
		} else {
			picked = lastAutoDiffMode === "split" ? "unified" : "split";
		}
		lastAutoDiffMode = picked;
	} else {
		picked = rng() < 0.5 ? "split" : "unified";
	}
	if (diffLayoutByKey.size >= DIFF_LAYOUT_CACHE_MAX) {
		const oldest = diffLayoutByKey.keys().next().value;
		if (oldest !== undefined) diffLayoutByKey.delete(oldest);
	}
	diffLayoutByKey.set(rowKey, picked);
	return picked;
}

/**
 * Render an inline tool diff block with syntax highlighting, intra-line word
 * highlights, and adaptive or 50/50 split/unified layout.
 */
export function renderTui3InlineDiff(
	diffText: string | undefined,
	filePath: string | undefined,
	width: number,
	theme: Tui3Theme,
	expanded = false,
	mode: Tui3DiffMode = "auto",
): string[] {
	if (!diffText || !diffText.trim() || width < 8) return [];
	const cap = expanded ? INLINE_DIFF_EXPANDED_CAP : INLINE_DIFF_COLLAPSED_CAP;
	const cacheKey = `${theme.name}\0${width}\0${cap}\0${mode}\0${filePath ?? ""}\0${diffText}`;
	const cached = inlineDiffCache.get(cacheKey);
	if (cached) return cached;

	const files = parseDiffFiles(diffText, extractDiffFilePath(filePath));
	const out: string[] = [];

	for (const file of files) {
		const { unified, split, hasDeletions, hasContext } = buildStyledDiffFile(file, theme);
		const minSplitWidth = mode === "split" ? SPLIT_EXPLICIT_MIN_WIDTH : SPLIT_MIN_WIDTH;
		const canSplit = hasDeletions || (mode === "split" && hasContext);
		const useSplit = mode !== "unified" && width >= minSplitWidth && canSplit;
		if (useSplit) {
			for (const pair of split) {
				out.push(...renderSplitDiffRows(pair, width, theme));
			}
		} else {
			for (const item of unified) {
				out.push(...renderUnifiedDiffRows(item, width, theme));
			}
		}
	}

	let finalLines = out;
	if (out.length > cap) {
		const hidden = out.length - cap;
		finalLines = [
			...out.slice(0, cap),
			paintSurfaceBand(
				paintFg(`  … ${hidden} more diff lines (Ctrl+O to expand)`, theme.textMuted),
				width,
				theme.panelBg,
			),
		];
	}

	if (inlineDiffCache.size >= DIFF_CACHE_MAX) {
		const oldest = inlineDiffCache.keys().next().value;
		if (oldest !== undefined) inlineDiffCache.delete(oldest);
	}
	inlineDiffCache.set(cacheKey, finalLines);
	return finalLines;
}

/** Full-screen `/diff` viewer powered by TUI3's syntax + word-pill + split diff engine. */
export function renderTui3DiffViewer(
	viewer: DiffViewerView,
	width: number,
	height: number,
	theme: Tui3Theme,
): string[] {
	const safeW = Math.max(20, width);
	const safeH = Math.max(6, height);
	const doc = getDiffViewerDoc(viewer.diff);
	const files = doc.files;
	const totalAdd = doc.totalAdd;
	const totalDel = doc.totalDel;

	const defaultMode: "split" | "unified" = safeW >= SPLIT_MIN_WIDTH ? "split" : "unified";
	const activeMode: "split" | "unified" =
		viewer.mode === "split"
			? safeW >= SPLIT_EXPLICIT_MIN_WIDTH
				? "split"
				: "unified"
			: viewer.mode === "unified"
				? "unified"
				: defaultMode;

	const layout = getViewerLayout(doc, safeW, activeMode);
	const viewHeight = Math.max(1, safeH - 3);
	const totalBodyLines = layout.totalBodyLines;
	const maxScroll = Math.max(0, totalBodyLines - viewHeight);
	const scroll = Math.max(0, Math.min(viewer.scroll, maxScroll));
	const windowEnd = Math.min(totalBodyLines, scroll + viewHeight);

	const visible: string[] = [];
	const blankLine = paintSurfaceBand("", safeW, theme.canvasBg);
	const themeChunks = getViewerThemeChunks(doc, theme.name);
	const renderedByFile = getViewerRenderedRows(doc, theme.name, safeW, activeMode);

	if (scroll < windowEnd && doc.structural.length > 0) {
		let lo = 0;
		let hi = doc.structural.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (layout.fileEnds[mid]! <= scroll) lo = mid + 1;
			else hi = mid;
		}
		for (let fi = lo; fi < doc.structural.length && layout.fileStarts[fi]! < windowEnd; fi += 1) {
			const sf = doc.structural[fi]!;
			const file = sf.file;
			const fileStart = layout.fileStarts[fi]!;
			const fileEnd = layout.fileEnds[fi]!;
			const hasTitle = layout.hasHeader[fi] === 1;
			let bodyStart = fileStart;

			if (hasTitle) {
				if (fileStart >= scroll && fileStart < windowEnd) {
					const badge = `${paintFgBold(`+${file.additions}`, theme.diffAddSign)} ${paintFgBold(`-${file.deletions}`, theme.diffDelSign)}`;
					const title = paintFgBold(` ● ${file.filePath}`, theme.textPrimary);
					const gap = Math.max(2, safeW - visibleWidth(title) - visibleWidth(badge) - 1);
					visible.push(
						paintSurfaceBand(`${title}${" ".repeat(gap)}${badge}`, safeW, theme.elevatedBg),
					);
				}
				bodyStart += 1;
			}

			const useSplit = activeMode === "split" && (sf.hasDeletions || sf.hasContext);
			const starts = layout.rowStarts[fi]!;
			const rowCache = renderedByFile[fi]!;
			const chunkCache = themeChunks[fi]!;
			const rowCount = starts.length;
			const trailingLine = fileEnd - 1;

			if (rowCount > 0 && bodyStart < windowEnd && trailingLine > scroll) {
				let rLo = 0;
				let rHi = rowCount;
				while (rLo < rHi) {
					const mid = (rLo + rHi) >>> 1;
					const nextStart = mid + 1 < rowCount ? starts[mid + 1]! : trailingLine;
					if (nextStart <= scroll) rLo = mid + 1;
					else rHi = mid;
				}
				for (let ri = rLo; ri < rowCount && starts[ri]! < windowEnd; ri += 1) {
					const rStart = starts[ri]!;
					let lines = rowCache.get(ri);
					if (!lines) {
						if (useSplit) {
							const pair = getStyledSplitPair(sf, chunkCache, ri, theme);
							lines = renderSplitDiffRows(pair, safeW, theme);
						} else {
							const item = getStyledUnifiedRow(sf, chunkCache, ri, theme);
							lines = renderUnifiedDiffRows(item, safeW, theme);
						}
						rowCache.set(ri, lines);
					}
					const from = Math.max(0, scroll - rStart);
					const to = Math.min(lines.length, windowEnd - rStart);
					for (let k = from; k < to; k += 1) {
						visible.push(lines[k]!);
					}
				}
			}

			if (trailingLine >= scroll && trailingLine < windowEnd) {
				visible.push(blankLine);
			}
		}
	}

	while (visible.length < viewHeight) {
		visible.push(blankLine);
	}

	const headerLeft = `${paintFgBold(" ● GIT DIFF", theme.accentPrimary)}  ${paintFg(`${files.length} file${files.length === 1 ? "" : "s"}`, theme.textMuted)}`;
	const headerRight = `${paintFgBold(`+${totalAdd}`, theme.diffAddSign)} ${paintFgBold(`-${totalDel}`, theme.diffDelSign)}  ${paintFg(activeMode, theme.accentSecondary)} `;
	const headerGap = Math.max(1, safeW - visibleWidth(headerLeft) - visibleWidth(headerRight));
	const header = paintSurfaceBand(`${headerLeft}${" ".repeat(headerGap)}${headerRight}`, safeW, theme.panelBg);
	const divider = paintSurfaceBand(paintFg("─".repeat(safeW), theme.hairline), safeW, theme.canvasBg);

	const pct = totalBodyLines <= viewHeight ? "100%" : `${Math.round(((scroll + viewHeight) / totalBodyLines) * 100)}%`;
	const footerLeft = paintFg(" ↑/↓ j/k scroll · v/Tab split·unified · PgUp/PgDn page · g/G top/bottom · Esc close", theme.textMuted);
	const footerRight = paintFg(`${pct} `, theme.textSecondary);
	const footerGap = Math.max(1, safeW - visibleWidth(footerLeft) - visibleWidth(footerRight));
	const footer = paintSurfaceBand(`${footerLeft}${" ".repeat(footerGap)}${footerRight}`, safeW, theme.panelBg);

	return [header, divider, ...visible, footer].map((l) => fitWidth(l, safeW));
}
