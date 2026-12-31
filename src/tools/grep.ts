// grep.ts, Svelka grep tool.
// Primary: spawns ripgrep (rg). Fallback: pure-JS regex walk (no extra deps).
// Ports behavior from the GrepTool reference.
// No TUI/dual-brain coupling. No npm deps.

import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { HOME_SKIP_DIRS } from "./glob.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { yieldToEventLoop } from "../utils/yield.ts";
// Note: types.ts is part of the Svelka tool CONTRACT delivered alongside this file.

const execFileAsync = promisify(execFile);

// ── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_HEAD_LIMIT = 250;
const MAX_COLUMNS = 500;
const MAX_RESULT_CHARS = 20_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const VCS_DIRS = new Set([".git", ".svn", ".hg", ".bzr", ".jj", ".sl"]);
/**
 * Files / dir entries between event-loop yields in the pure-JS fallback path.
 * Without this, a broad Grep (or Zeus fan-out of many Greps) freezes the Ink
 * TUI for the whole walk: spinner and elapsed clock both stop.
 */
const YIELD_EVERY = 100;

/** Common subset of ripgrep's --type DB. */
const TYPE_EXTENSIONS: Record<string, string[]> = {
	js: ["js", "jsx", "mjs", "cjs"],
	ts: ["ts", "tsx", "mts", "cts"],
	py: ["py", "pyi"],
	go: ["go"],
	rust: ["rs"],
	java: ["java"],
	c: ["c", "h"],
	cpp: ["cpp", "cc", "cxx", "hpp", "hh", "hxx"],
	ruby: ["rb"],
	php: ["php"],
	sh: ["sh", "bash", "zsh"],
	json: ["json"],
	yaml: ["yaml", "yml"],
	toml: ["toml"],
	md: ["md", "markdown"],
	html: ["html", "htm"],
	css: ["css", "scss", "sass", "less"],
};

// ── Input types ───────────────────────────────────────────────────────────────

interface GrepInput {
	pattern: string;
	path?: string;
	glob?: string;
	type?: string;
	output_mode?: "content" | "files_with_matches" | "count";
	"-B"?: number;
	"-A"?: number;
	"-C"?: number;
	context?: number;
	"-n"?: boolean;
	"-i"?: boolean;
	head_limit?: number;
	offset?: number;
	multiline?: boolean;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function capResult(s: string): string {
	if (s.length <= MAX_RESULT_CHARS) return s;
	return (
		`${s.slice(0, MAX_RESULT_CHARS)}\n\n` +
		`[Output truncated at ${MAX_RESULT_CHARS} characters. ` +
		`Narrow the pattern, add a glob/type filter, or use head_limit/offset to page through the results.]`
	);
}

function applyHeadLimit<T>(
	items: T[],
	limit: number | undefined,
	offset: number,
): { items: T[]; appliedLimit: number | undefined } {
	if (limit === 0) {
		return { items: items.slice(offset), appliedLimit: undefined };
	}
	const eff = limit ?? DEFAULT_HEAD_LIMIT;
	const sliced = items.slice(offset, offset + eff);
	const wasTruncated = items.length - offset > eff;
	return { items: sliced, appliedLimit: wasTruncated ? eff : undefined };
}

function formatLimitInfo(
	appliedLimit: number | undefined,
	appliedOffset: number,
): string {
	const parts: string[] = [];
	if (appliedLimit !== undefined) parts.push(`limit: ${appliedLimit}`);
	if (appliedOffset) parts.push(`offset: ${appliedOffset}`);
	return parts.join(", ");
}

/** Make path cwd-relative; keep absolute if it would escape with "..". */
function relToCwd(absPath: string, cwd: string): string {
	const rel = relative(cwd, absPath);
	return rel.startsWith("..") ? absPath : rel;
}

function capColumns(line: string): string {
	return line.length > MAX_COLUMNS
		? `${line.slice(0, MAX_COLUMNS)} [... line truncated ...]`
		: line;
}

/** Resolve `~` and relative paths against cwd. */
function expandPath(p: string, cwd: string): string {
	if (p.startsWith("~/") || p === "~") {
		const home = process.env.HOME ?? "/";
		return join(home, p.slice(1));
	}
	if (p.startsWith("/")) return normalize(p);
	return join(cwd, p);
}

// ── ripgrep path discovery ────────────────────────────────────────────────────

let rgLookup: Promise<string | null> | undefined;

/** Find rg: explicit override, bundled sidecar next to the executable, then PATH. */
function findRg(): Promise<string | null> {
	rgLookup ??= (async () => {
		const exe = process.platform === "win32" ? "rg.exe" : "rg";
		const candidates = [
			process.env.NAKATA_RG_PATH,
			join(dirname(process.execPath), exe),
			"rg",
			"/opt/homebrew/bin/rg",
			"/usr/local/bin/rg",
			"/usr/bin/rg",
		].filter((bin): bin is string => Boolean(bin));
		for (const bin of candidates) {
			try {
				await execFileAsync(bin, ["--version"], { timeout: 3_000 });
				return bin;
			} catch {}
		}
		return null;
	})();
	return rgLookup;
}

// ── ripgrep execution (primary path) ─────────────────────────────────────────

interface RgResult {
	lines: string[];
}

async function runRg(
	input: GrepInput,
	searchTarget: string,
	signal?: AbortSignal,
): Promise<RgResult | null> {
	const rg = await findRg();
	if (!rg) return null;

	const args: string[] = ["--hidden"];

	// Exclude VCS dirs
	for (const dir of VCS_DIRS) {
		args.push("--glob", `!${dir}`);
		args.push("--glob", `!${dir}/**`);
	}

	// Max column width (prevents base64/minified content from cluttering output)
	args.push("--max-columns", String(MAX_COLUMNS));

	if (input.multiline) {
		args.push("-U", "--multiline-dotall");
	}
	if (input["-i"]) {
		args.push("-i");
	}

	const mode = input.output_mode ?? "files_with_matches";

	if (mode === "files_with_matches") {
		args.push("-l");
	} else if (mode === "count") {
		args.push("-c");
	}

	if (mode === "content") {
		if (input["-n"] !== false) {
			args.push("-n");
		}
		const ctxC = input.context ?? input["-C"];
		if (ctxC !== undefined) {
			args.push("-C", String(ctxC));
		} else {
			if (input["-B"] !== undefined) args.push("-B", String(input["-B"]));
			if (input["-A"] !== undefined) args.push("-A", String(input["-A"]));
		}
	}

	// Pattern (guard against flag-like patterns)
	if (input.pattern.startsWith("-")) {
		args.push("-e", input.pattern);
	} else {
		args.push(input.pattern);
	}

	if (input.type) {
		args.push("--type", input.type);
	}

	if (input.glob) {
		const globPatterns: string[] = [];
		for (const raw of input.glob.split(/\s+/).filter(Boolean)) {
			if (raw.includes("{") && raw.includes("}")) {
				globPatterns.push(raw);
			} else {
				globPatterns.push(...raw.split(",").filter(Boolean));
			}
		}
		for (const g of globPatterns) {
			args.push("--glob", g);
		}
	}

	args.push(searchTarget);

	try {
		const { stdout } = await execFileAsync(rg, args, {
			timeout: 30_000,
			maxBuffer: 50 * 1024 * 1024,
			signal,
		} as Parameters<typeof execFileAsync>[2]);
		const lines = (stdout as string).split("\n").filter((l) => l.length > 0);
		return { lines };
	} catch (err: unknown) {
		// Exit code 1 = no matches (not an error in rg); exit code 0 = matches found.
		const e = err as { code?: number; stdout?: string };
		if (e.code === 1) {
			// rg exits 1 when no matches, that's a valid empty result
			return { lines: [] };
		}
		if (typeof e.stdout === "string" && e.stdout.length > 0) {
			// Partial output (e.g. timeout killed it)
			return { lines: e.stdout.split("\n").filter((l) => l.length > 0) };
		}
		// rg not usable (e.g. unknown --type), fall back to JS
		return null;
	}
}

// ── Pure-JS fallback ─────────────────────────────────────────────────────────

interface FileMatch {
	line: number; // 1-based
	text: string;
}

function extOf(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Simple glob → regex (supports *, **, ?, {a,b}, no picomatch dep). */
function globToRegex(glob: string): RegExp {
	// Escape regex specials except the glob metacharacters * ? { } ,
	let src = glob.replace(/[.+^$[\]\\()]/g, "\\$&");
	// {a,b,c} → (a|b|c); a '*' inside an alternative stays a normal glob '*'
	// and is expanded by the passes below.
	src = src.replace(/\{([^}]+)\}/g, (_, inner: string) => {
		return `(${inner.split(",").map((s) => s.trim()).join("|")})`;
	});
	// Globstar handling via sentinels so '**', '*' and '?' don't collide. This
	// replaces the old variable-length lookbehind, which left a bare '*' and let
	// 'src/**/*.ts' match double-slash paths ('src//bar.ts'):
	//   '**/' → zero or more WHOLE directory segments  (?:[^/]+/)*
	//   '**'  → anything, across separators             .*
	//   '*'   → anything within one segment             [^/]*
	//   '?'   → one char within one segment             [^/]
	const SS = "\x00GSS\x00"; // sentinel for '**/'
	const SD = "\x00GSD\x00"; // sentinel for a lone '**'
	src = src.replace(/\*\*\//g, SS);
	src = src.replace(/\*\*/g, SD);
	src = src.replace(/\*/g, "[^/]*");
	src = src.replace(/\?/g, "[^/]");
	src = src.split(SS).join("(?:[^/]+/)*");
	src = src.split(SD).join(".*");
	return new RegExp(`(^|/)${src}$`);
}

function searchFileFallback(
	absPath: string,
	regex: RegExp,
	multiline: boolean,
): FileMatch[] {
	let size: number;
	try {
		size = statSync(absPath).size;
	} catch {
		return [];
	}
	if (size > MAX_FILE_BYTES) return [];

	let content: string;
	try {
		content = readFileSync(absPath, "utf-8");
	} catch {
		return [];
	}
	if (content.includes("\0")) return []; // binary

	const lines = content.split("\n");
	const matches: FileMatch[] = [];

	if (multiline) {
		const re = new RegExp(
			regex.source,
			regex.flags.includes("g") ? regex.flags : `${regex.flags}g`,
		);
		// Precompute newline offsets once so match→line is O(log n), not
		// O(n) per match via content.slice(0, i).split("\n") (catastrophic
		// on large files with many hits; freezes the TUI mid-Zeus).
		const nlOffsets: number[] = [0];
		for (let i = 0; i < content.length; i++) {
			if (content.charCodeAt(i) === 10) nlOffsets.push(i + 1);
		}
		const lineAt = (idx: number): number => {
			let lo = 0;
			let hi = nlOffsets.length - 1;
			while (lo < hi) {
				const mid = (lo + hi + 1) >> 1;
				if (nlOffsets[mid]! <= idx) lo = mid;
				else hi = mid - 1;
			}
			return lo + 1;
		};
		let m: RegExpExecArray | null;
		let lastLine = -1;
		while ((m = re.exec(content)) !== null) {
			const lineNo = lineAt(m.index);
			if (lineNo !== lastLine) {
				matches.push({ line: lineNo, text: capColumns(lines[lineNo - 1] ?? "") });
				lastLine = lineNo;
			}
			if (m.index === re.lastIndex) re.lastIndex++;
		}
		return matches;
	}

	for (let i = 0; i < lines.length; i++) {
		regex.lastIndex = 0;
		if (regex.test(lines[i]!)) {
			matches.push({ line: i + 1, text: capColumns(lines[i]!) });
		}
	}
	return matches;
}

const FALLBACK_MAX_VISITED = 150_000;
const FALLBACK_MAX_WALK_MS = 15_000;
const FALLBACK_READDIR_TIMEOUT_MS = 1_500;

async function readdirAsyncBounded(dir: string): Promise<Dirent<string>[] | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			readdir(dir, { withFileTypes: true, encoding: "utf8" }).catch(() => null),
			new Promise<null>((res) => {
				timer = setTimeout(() => res(null), FALLBACK_READDIR_TIMEOUT_MS);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function walkFallback(
	dir: string,
	typeExts: Set<string> | undefined,
	globRe: RegExp | undefined,
	searchRoot: string,
	counter: { value: number },
	deadlineMs: number,
	skipHomeAtRoot: boolean,
): Promise<string[]> {
	const files: string[] = [];
	if (Date.now() >= deadlineMs || counter.value >= FALLBACK_MAX_VISITED) return files;
	const entries = await readdirAsyncBounded(dir);
	if (!entries) return files;
	const isRoot = dir === searchRoot;
	for (const entry of entries) {
		if (++counter.value % YIELD_EVERY === 0) {
			if (Date.now() >= deadlineMs || counter.value >= FALLBACK_MAX_VISITED) return files;
			await yieldToEventLoop();
		}
		const name = entry.name as string;
		const full = join(dir, name);
		if (entry.isDirectory()) {
			if (VCS_DIRS.has(name) || name === "node_modules") continue;
			if (isRoot && skipHomeAtRoot && HOME_SKIP_DIRS.has(name)) continue;
			files.push(
				...(await walkFallback(full, typeExts, globRe, searchRoot, counter, deadlineMs, false)),
			);
		} else if (entry.isFile()) {
			if (typeExts && !typeExts.has(extOf(name))) continue;
			if (globRe) {
				const rel = relative(searchRoot, full);
				if (!globRe.test(rel) && !globRe.test(name)) continue;
			}
			files.push(full);
		}
	}
	return files;
}

async function runFallback(
	input: GrepInput,
	searchTarget: string,
	cwd: string,
): Promise<string> {
	const mode = input.output_mode ?? "files_with_matches";
	const offset = input.offset ?? 0;

	// Build regex
	const caseInsensitive = input["-i"] ?? false;
	const multiline = input.multiline ?? false;
	let flags = "g";
	if (caseInsensitive) flags += "i";
	if (multiline) flags += "s";
	let regex: RegExp;
	try {
		regex = new RegExp(input.pattern, flags);
	} catch (err) {
		return `Error: invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`;
	}

	// Type filter
	let typeExts: Set<string> | undefined;
	if (input.type) {
		const exts = TYPE_EXTENSIONS[input.type.toLowerCase()];
		if (!exts) {
			return `Error: unknown type "${input.type}". Supported: ${Object.keys(TYPE_EXTENSIONS).join(", ")}.`;
		}
		typeExts = new Set(exts);
	}

	// Glob filter
	let globRe: RegExp | undefined;
	if (input.glob) {
		// Combine multiple glob patterns with OR
		const parts: string[] = [];
		for (const raw of input.glob.split(/\s+/).filter(Boolean)) {
			if (raw.includes("{") && raw.includes("}")) {
				parts.push(raw);
			} else {
				parts.push(...raw.split(",").filter(Boolean));
			}
		}
		// Build a single combined regex that matches if any pattern matches
		if (parts.length === 1) {
			globRe = globToRegex(parts[0]!);
		} else {
			const combined = parts.map((p) => globToRegex(p).source).join("|");
			globRe = new RegExp(combined);
		}
	}

	// Collect files
	let files: string[] = [];
	let targetStat: ReturnType<typeof statSync>;
	try {
		targetStat = statSync(searchTarget);
	} catch {
		return `Path does not exist: ${searchTarget}. Note: your current working directory is ${cwd}.`;
	}

	if (targetStat.isFile()) {
		const name = searchTarget.slice(searchTarget.lastIndexOf("/") + 1);
		if (!typeExts || typeExts.has(extOf(name))) {
			files.push(searchTarget);
		}
	} else {
		files = await walkFallback(
			searchTarget,
			typeExts,
			globRe,
			searchTarget,
			{ value: 0 },
			Date.now() + FALLBACK_MAX_WALK_MS,
			resolve(searchTarget) === resolve(homedir()),
		);
	}

	// Search files (yield so parallel Zeus Greps do not peg the TUI thread).
	const perFile: { file: string; matches: FileMatch[] }[] = [];
	for (let i = 0; i < files.length; i++) {
		if (i > 0 && i % YIELD_EVERY === 0) await yieldToEventLoop();
		const file = files[i]!;
		const m = searchFileFallback(file, regex, multiline);
		if (m.length > 0) perFile.push({ file, matches: m });
	}

	// ── files_with_matches ──
	if (mode === "files_with_matches") {
		const mtimes = await statMtimes(perFile.map((p) => p.file));
		const fileList = perFile
			.map((p, i) => ({ rel: relToCwd(p.file, cwd), mtime: mtimes[i] ?? 0 }))
			.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel))
			.map((p) => p.rel);
		const { items, appliedLimit } = applyHeadLimit(fileList, input.head_limit, offset);
		if (items.length === 0) return "No files found";
		const limitInfo = formatLimitInfo(appliedLimit, offset);
		const head = `Found ${items.length} file${items.length === 1 ? "" : "s"}${limitInfo ? ` ${limitInfo}` : ""}`;
		return capResult(`${head}\n${items.join("\n")}`);
	}

	// ── count ──
	if (mode === "count") {
		const entries = perFile.map((p) => ({
			file: relToCwd(p.file, cwd),
			count: p.matches.length,
		}));
		const { items, appliedLimit } = applyHeadLimit(entries, input.head_limit, offset);
		const limitInfo = formatLimitInfo(appliedLimit, offset);
		const total = items.reduce((s, e) => s + e.count, 0);
		const body =
			items.length === 0
				? "No matches found"
				: items.map((e) => `${e.file}:${e.count}`).join("\n");
		const summary =
			`Found ${total} total ${total === 1 ? "occurrence" : "occurrences"} across ${items.length} ${items.length === 1 ? "file" : "files"}.` +
			(limitInfo ? ` with pagination = ${limitInfo}` : "");
		return capResult(`${body}\n\n${summary}`);
	}

	// ── content ──
	const showLineNumbers = input["-n"] ?? true;
	const ctxC = input.context ?? input["-C"];
	const before = ctxC ?? input["-B"] ?? 0;
	const after = ctxC ?? input["-A"] ?? 0;

	const outLines: string[] = [];
	for (const { file, matches } of perFile) {
		const relFile = relToCwd(file, cwd);
		let allLines: string[] = [];
		if (before > 0 || after > 0) {
			try {
				allLines = readFileSync(file, "utf-8").split("\n");
			} catch { /* skip */ }
		}
		const matchLineNos = new Set(matches.map((m) => m.line));
		const emit = new Set<number>();
		for (const m of matches) {
			for (let l = m.line - before; l <= m.line + after; l++) {
				if (l >= 1) emit.add(l);
			}
		}
		const sorted = [...emit].sort((a, b) => a - b);
		let prev = -1;
		for (const lineNo of sorted) {
			if (prev !== -1 && lineNo > prev + 1) outLines.push("--");
			const isMatch = matchLineNos.has(lineNo);
			const text =
				before > 0 || after > 0
					? capColumns(allLines[lineNo - 1] ?? "")
					: (matches.find((m) => m.line === lineNo)?.text ?? "");
			const sep = isMatch ? ":" : "-";
			const loc = showLineNumbers ? `${lineNo}${sep}` : "";
			outLines.push(`${relFile}${sep}${loc}${text}`);
			prev = lineNo;
		}
	}

	const { items, appliedLimit } = applyHeadLimit(outLines, input.head_limit, offset);
	const limitInfo = formatLimitInfo(appliedLimit, offset);
	const result = items.length === 0 ? "No matches found" : items.join("\n");
	return capResult(
		limitInfo ? `${result}\n\n[Showing results with pagination = ${limitInfo}]` : result,
	);
}

// ── rg output → formatted string ─────────────────────────────────────────────

const STAT_CONCURRENCY = 64;

async function statMtimes(absPaths: readonly string[]): Promise<number[]> {
	const mtimes = new Array<number>(absPaths.length).fill(0);
	let next = 0;
	const workers = Math.min(STAT_CONCURRENCY, absPaths.length);
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (next < absPaths.length) {
				const idx = next++;
				try {
					mtimes[idx] = (await stat(absPaths[idx]!)).mtimeMs;
				} catch {
					/* file vanished */
				}
			}
		}),
	);
	return mtimes;
}

async function formatRgOutput(
	lines: string[],
	mode: "content" | "files_with_matches" | "count",
	cwd: string,
	input: GrepInput,
): Promise<string> {
	const offset = input.offset ?? 0;

	if (mode === "files_with_matches") {
		// rg -l returns one absolute/relative path per line; sort by mtime desc.
		const absPaths = lines.map((p) => (p.startsWith("/") ? p : join(cwd, p)));
		const mtimes = await statMtimes(absPaths);
		const withMtime = absPaths.map((abs, i) => ({
			rel: relToCwd(abs, cwd),
			mtime: mtimes[i] ?? 0,
		}));
		withMtime.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
		const fileList = withMtime.map((x) => x.rel);
		const { items, appliedLimit } = applyHeadLimit(fileList, input.head_limit, offset);
		if (items.length === 0) return "No files found";
		const limitInfo = formatLimitInfo(appliedLimit, offset);
		const head = `Found ${items.length} file${items.length === 1 ? "" : "s"}${limitInfo ? ` ${limitInfo}` : ""}`;
		return capResult(`${head}\n${items.join("\n")}`);
	}

	if (mode === "count") {
		// rg -c returns "path:count" per file
		const { items, appliedLimit } = applyHeadLimit(lines, input.head_limit, offset);
		const converted = items.map((line) => {
			const idx = line.lastIndexOf(":");
			if (idx > 0) {
				const abs = line.slice(0, idx);
				const count = line.slice(idx);
				return `${relToCwd(abs.startsWith("/") ? abs : join(cwd, abs), cwd)}${count}`;
			}
			return line;
		});
		const limitInfo = formatLimitInfo(appliedLimit, offset);
		let total = 0;
		let fileCount = 0;
		for (const line of converted) {
			const idx = line.lastIndexOf(":");
			if (idx > 0) {
				const n = parseInt(line.slice(idx + 1), 10);
				if (!isNaN(n)) { total += n; fileCount++; }
			}
		}
		const body = converted.length === 0 ? "No matches found" : converted.join("\n");
		const summary =
			`Found ${total} total ${total === 1 ? "occurrence" : "occurrences"} across ${fileCount} ${fileCount === 1 ? "file" : "files"}.` +
			(limitInfo ? ` with pagination = ${limitInfo}` : "");
		return capResult(`${body}\n\n${summary}`);
	}

	// content mode: rg outputs "path:linenum:text" lines (with -n)
	const { items, appliedLimit } = applyHeadLimit(lines, input.head_limit, offset);
	const converted = items.map((line) => {
		// rg -n emits "<path><sep><linenum><sep><text>": sep is ":" for match lines
		// and "-" for context lines (-A/-B/-C). Anchor on <sep><digits><same-sep>
		// (backreference) so a path that itself contains ":" or "-" (very common for
		// context lines like foo-bar.ts, or any "http://" in text) is not mis-split.
		// The old "first colon" heuristic mangled every context line whose text held
		// a colon. rg's file/group separator lines ("--") lack this structure and
		// pass through unchanged.
		const m = /^(.+?)([:-])\d+\2/.exec(line);
		if (m && m[1].length > 0) {
			const maybePath = m[1];
			const abs = maybePath.startsWith("/") ? maybePath : join(cwd, maybePath);
			const rest = line.slice(maybePath.length);
			return `${relToCwd(abs, cwd)}${rest}`;
		}
		return line;
	});
	const limitInfo = formatLimitInfo(appliedLimit, offset);
	const result = converted.length === 0 ? "No matches found" : converted.join("\n");
	return capResult(
		limitInfo ? `${result}\n\n[Showing results with pagination = ${limitInfo}]` : result,
	);
}

// ── Tool execute ──────────────────────────────────────────────────────────────

async function executeGrep(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResultData> {
	const typed = input as unknown as GrepInput;

	if (!typed.pattern || typeof typed.pattern !== "string") {
		return { content: "Error: pattern is required", isError: true };
	}

	// Validate type early (before spawning rg) so the error is clear
	if (typed.type && !TYPE_EXTENSIONS[typed.type.toLowerCase()]) {
		return {
			content: `Error: unknown type "${typed.type}". Supported: ${Object.keys(TYPE_EXTENSIONS).join(", ")}.`,
			isError: true,
		};
	}

	const searchTarget = typed.path ? expandPath(typed.path, ctx.cwd) : ctx.cwd;

	// Check path exists
	try {
		statSync(searchTarget);
	} catch {
		return {
			content: `Path does not exist: ${searchTarget}. Note: your current working directory is ${ctx.cwd}.`,
			isError: true,
		};
	}

	const mode = typed.output_mode ?? "files_with_matches";

	// Try ripgrep first
	const rgResult = await runRg(typed, searchTarget, ctx.signal);
	if (rgResult !== null) {
		const content = await formatRgOutput(rgResult.lines, mode, ctx.cwd, typed);
		return { content };
	}

	// Fallback: pure JS
	const content = await runFallback(typed, searchTarget, ctx.cwd);
	if (content.startsWith("Error:")) {
		return { content, isError: true };
	}
	return { content };
}

// ── Export ────────────────────────────────────────────────────────────────────

export const grepTool: Tool = {
	name: "Grep",
	description:
		"Search file contents with a regex (ripgrep-style). Read-only. " +
		'Modes: files_with_matches (default), content, count. ' +
		"Supports glob/type filters, context lines (-A/-B/-C), " +
		"case-insensitive (-i), head_limit/offset paging.",
	inputSchema: {
		type: "object",
		properties: {
			pattern: {
				type: "string",
				description: "The regular expression pattern to search for in file contents.",
			},
			path: {
				type: "string",
				description:
					"File or directory to search in. Defaults to the current working directory.",
			},
			glob: {
				type: "string",
				description:
					'Glob pattern to filter files, e.g. "*.ts" or "*.{ts,tsx}". Comma/space separated.',
			},
			type: {
				type: "string",
				description:
					"File type filter (js, ts, py, go, rust, java, c, cpp, ruby, php, sh, json, yaml, toml, md, html, css). More efficient than glob.",
			},
			output_mode: {
				type: "string",
				enum: ["content", "files_with_matches", "count"],
				description:
					'"content" shows matching lines, "files_with_matches" shows file paths (default), "count" shows match counts.',
			},
			"-B": {
				type: "number",
				description: "Lines of context before each match (content mode only).",
			},
			"-A": {
				type: "number",
				description: "Lines of context after each match (content mode only).",
			},
			"-C": {
				type: "number",
				description: "Lines of context before and after each match (content mode only). Alias for context.",
			},
			context: {
				type: "number",
				description: "Lines of context before and after each match (content mode only). Same as -C.",
			},
			"-n": {
				type: "boolean",
				description: "Show line numbers (content mode, default true).",
			},
			"-i": {
				type: "boolean",
				description: "Case-insensitive search.",
			},
			head_limit: {
				type: "number",
				description:
					"Cap output to first N entries (default 250). Pass 0 for unlimited.",
			},
			offset: {
				type: "number",
				description: "Skip first N entries before applying head_limit (default 0).",
			},
			multiline: {
				type: "boolean",
				description:
					"Enable multiline mode: pattern may span lines and . matches newlines (default false).",
			},
		},
		required: ["pattern"],
	},
	readOnly: true,
	concurrencySafe: true,
	zeusEligible: true,
	execute: executeGrep,
};
