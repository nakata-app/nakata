// Svelka GlobTool, fast file pattern match, returns paths sorted by mtime.
//
// Ported faithfully from svelka src/tools/glob.ts (a port of the
// GlobTool reference). Strips all TUI / dual-brain coupling.
// Zero new npm deps: picomatch → node:path.matchesGlob. NOTE the matcher is
//   runtime-sensitive: Bun's matchesGlob is dot-INCLUSIVE (a hidden entry matches
//   `*`/`**`), Node ≥ 20.17's is dot-EXCLUSIVE. Svelka runs on Bun (the bin shebang
//   is `bun`), so hidden-file globbing works; smoke-glob.ts locks this in and would
//   catch a divergence if the tool is ever run on Node or the matcher is swapped.
//   ignore pkg → inline minimal gitignore pattern matcher (covers the common cases
//   of the reference matcher; full parent-tree walk is not ported).
//
// Behavior faithful to the reference:
//   • params: `pattern` (required), `path` (optional dir).
//   • absolute glob patterns: static base dir is extracted, pattern relativized.
//   • results sorted by mtime ascending (oldest first), capped at 100.
//   • output paths relativized under session cwd; paths outside cwd stay absolute.
//   • hidden files included by default (SVELKA_GLOB_HIDDEN env, default true);
//     relies on Bun's dot-inclusive matchesGlob (see the matcher note above).
//   • .gitignore NOT respected by default (SVELKA_GLOB_NO_IGNORE env, default true);
//     set to 'false' to enable per-tree .gitignore filtering.
//   • symlinked dirs not followed (no cycles).

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	matchesGlob,
	relative,
	resolve,
	sep,
} from "node:path";
import { yieldToEventLoop } from "../utils/yield.ts";
import { expandToolPath } from "./file-state.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// ─── constants ───────────────────────────────────────────────────────────────

const DEFAULT_LIMIT = 100;
/** Safety ceiling on total matches before sort, to bound cost on huge trees. */
const MAX_SCAN_MATCHES = 5000;
/** Safety ceiling on total directory entries visited in a single Glob walk. */
const MAX_VISITED_ENTRIES = 150_000;
/** Wall-clock ceiling (ms) for a single Glob walk so broad patterns never stall a workflow. */
const MAX_WALK_MS = 15_000;
/** Per-directory readdir timeout (ms) so macOS TCC / hung mounts never stall the walk. */
const READDIR_TIMEOUT_MS = 1_500;

/** Maximum concurrent directory reads during a Glob walk. */
const WALK_CONCURRENCY = 16;
/** Maximum concurrent `stat()` calls when sorting matched files by mtime. */
const STAT_CONCURRENCY = 64;
/**
 * Entries processed between event-loop yields during the walk.
 */
const YIELD_EVERY = 100;

/** VCS metadata and agent internal state dirs skipped unless explicitly targeted in pattern. */
const VCS_DIRS = new Set([".git", ".svn", ".hg", ".bzr", ".jj", ".sl", ".svelka", ".nakata"]);

/**
 * Top-level home-directory entries skipped when globbing directly from `~`
 * unless explicitly referenced in `pattern`. On macOS, Desktop/Documents/
 * Downloads/Movies/Music/Pictures/Library trigger kernel TCC openat blocks in
 * headless tmux/launchd sessions, and cache/toolchain trees contain 100k+ files.
 */
export const HOME_SKIP_DIRS = new Set([
	"Desktop",
	"Documents",
	"Downloads",
	"Library",
	"Movies",
	"Music",
	"Pictures",
	"Applications",
	"Public",
	"Backups",
	".Trash",
	".cache",
	".gemini",
	".hermes",
	".local",
	".nvm",
	".npm",
	".cargo",
	".rustup",
	".pyenv",
	".conda",
	".docker",
	".orbstack",
]);

async function readdirWithTimeout(
	dir: string,
	signal: AbortSignal | undefined,
	timeoutMs = READDIR_TIMEOUT_MS,
): Promise<Dirent[] | null> {
	if (signal?.aborted) return null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const racePromises: Promise<Dirent[] | null>[] = [
		readdir(dir, { withFileTypes: true }).catch(() => null),
		new Promise<null>((res) => {
			timer = setTimeout(() => res(null), timeoutMs);
		}),
	];
	if (signal) {
		racePromises.push(
			new Promise<null>((res) => {
				onAbort = () => res(null);
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		);
	}
	try {
		return await Promise.race(racePromises);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

// ─── env helpers ─────────────────────────────────────────────────────────────

function isEnvTruthy(value: string): boolean {
	const s = value.trim().toLowerCase();
	return s !== "" && s !== "false" && s !== "0" && s !== "no" && s !== "off";
}

/** Include hidden (dot-prefixed) entries? Default: yes. */
function globHidden(): boolean {
	return isEnvTruthy(process.env.SVELKA_GLOB_HIDDEN ?? "true");
}

/** Ignore .gitignore files? Default: yes (no-ignore on). */
function globNoIgnore(): boolean {
	return isEnvTruthy(process.env.SVELKA_GLOB_NO_IGNORE ?? "true");
}

// ─── path helpers ────────────────────────────────────────────────────────────

/**
 * Expand a user/model path to an absolute normalized path.
 * Handles leading `~` / `~/`, resolves relative paths against cwd.
 */

/**
 * Relativize `absPath` under `cwd` for token-saving output.
 * Paths that would escape cwd (start with '..') stay absolute.
 */
function toRelativePath(absPath: string, cwd: string): string {
	const rel = relative(cwd, absPath);
	return rel === "" || rel.startsWith("..") ? absPath : rel;
}

/**
 * Split a glob pattern into its static base directory and the remaining
 * relative pattern. Faithful port of the reference extractGlobBaseDirectory.
 */
export function extractGlobBaseDirectory(pattern: string): {
	baseDir: string;
	relativePattern: string;
} {
	const globChars = /[*?[{]/;
	const match = pattern.match(globChars);

	if (!match || match.index === undefined) {
		// No glob characters, treat as literal path.
		return { baseDir: dirname(pattern), relativePattern: basename(pattern) };
	}

	const staticPrefix = pattern.slice(0, match.index);
	const lastSepIndex = Math.max(
		staticPrefix.lastIndexOf("/"),
		staticPrefix.lastIndexOf(sep),
	);

	if (lastSepIndex === -1) {
		return { baseDir: "", relativePattern: pattern };
	}

	let baseDir = staticPrefix.slice(0, lastSepIndex);
	const relativePattern = pattern.slice(lastSepIndex + 1);

	if (baseDir === "" && lastSepIndex === 0) baseDir = "/";

	return { baseDir, relativePattern };
}

// ─── minimal gitignore matching (replaces the `ignore` npm package) ──────────
//
// The `ignore` package implements the full gitignore spec (negation ordering,
// last-match-wins, anchoring rules, etc.). This inline implementation covers
// the common cases:
//   • bare pattern (no slash): match the pattern against every path segment
//     and the full relative path, handles 'node_modules', '*.log', etc.
//   • pattern with slash / leading slash: anchored to the gitignore's directory.
//   • trailing slash (directory-only): strip it, then match same way (we match
//     both files and dirs because we test from walk; dirs cause descend-skip).
//   • negation lines ('!'): skipped here, unsupported; they are uncommon in
//     the "exclude from Glob" use-case and add last-match-wins complexity.
//     PARITY NOTE: if needed, adopt the `ignore` package (npm i ignore).

type GitignoreMatcher = (relPath: string, entryName: string, segments: readonly string[]) => boolean;

const GLOB_META_RE = /[*?[{(\\]/;

/**
 * Build a matcher from a single .gitignore line.
 * Returns null for comment/empty/negation lines.
 */
function buildLineMatcher(rawLine: string): GitignoreMatcher | null {
	const line = rawLine.trim();
	if (!line || line.startsWith("#") || line.startsWith("!")) return null;

	const dirOnly = line.endsWith("/");
	let p = dirOnly ? line.slice(0, -1) : line;
	if (!p) return null;

	// Anchor: pattern has a slash in it (not counting a trailing slash already removed)
	const hasSlash = p.includes("/");
	const hasGlob = GLOB_META_RE.test(p);

	if (hasSlash) {
		// Leading slash → anchored to this .gitignore's root; strip it.
		if (p.startsWith("/")) p = p.slice(1);
		if (!hasGlob) {
			const prefix = `${p}/`;
			return (relPath: string) => relPath === p || relPath.startsWith(prefix);
		}
		const subPattern = `${p}/**`;
		return (relPath: string) =>
			matchesGlob(relPath, p) ||
			matchesGlob(relPath, subPattern);
	}

	if (!hasGlob) {
		return (_relPath: string, entryName: string, segments: readonly string[]) => {
			if (entryName === p) return true;
			for (let i = 0; i < segments.length - 1; i++) {
				if (segments[i] === p) return true;
			}
			return false;
		};
	}

	const deepPattern = `**/${p}`;
	// No slash: match against every path segment (any depth), and also the
	// full relative path (handles patterns like 'dist' matching 'dist/index.js'
	// by matching the 'dist' segment which triggers directory pruning in walk).
	return (relPath: string, entryName: string, segments: readonly string[]) => {
		if (matchesGlob(entryName, p)) return true;
		for (let i = 0; i < segments.length - 1; i++) {
			if (matchesGlob(segments[i]!, p)) return true;
		}
		return matchesGlob(relPath, deepPattern);
	};
}

/** A .gitignore scope: matchers derived from one .gitignore file + its base dir relative to searchRoot. */
type IgnoreFrame = { relBaseFwd: string; matchers: GitignoreMatcher[] };

/** Load .gitignore matchers for a directory. Returns null if no .gitignore. */
async function loadGitignore(dir: string): Promise<GitignoreMatcher[] | null> {
	try {
		const text = await readFile(join(dir, ".gitignore"), "utf-8");
		const matchers = text
			.split(/\r?\n/)
			.map(buildLineMatcher)
			.filter((m): m is GitignoreMatcher => m !== null);
		return matchers.length > 0 ? matchers : null;
	} catch {
		return null; // absent or unreadable
	}
}

/**
 * True if any in-scope .gitignore matches `relFwdFromRoot`.
 * Each frame tests the path RELATIVE TO ITS OWN base directory.
 */
function gitIgnored(relFwdFromRoot: string, entryName: string, frames: IgnoreFrame[]): boolean {
	let rootSegments: string[] | undefined;
	for (let f = 0; f < frames.length; f++) {
		const { relBaseFwd, matchers } = frames[f]!;
		let relFwd: string;
		if (relBaseFwd === "") {
			relFwd = relFwdFromRoot;
		} else {
			if (!relFwdFromRoot.startsWith(relBaseFwd) || relFwdFromRoot.charCodeAt(relBaseFwd.length) !== 47) {
				continue;
			}
			relFwd = relFwdFromRoot.slice(relBaseFwd.length + 1);
			if (!relFwd) continue;
		}
		const segments =
			relBaseFwd === ""
				? (rootSegments ??= relFwd.split("/"))
				: relFwd.split("/");
		for (let m = 0; m < matchers.length; m++) {
			if (matchers[m]!(relFwd, entryName, segments)) return true;
		}
	}
	return false;
}

// ─── core walk ───────────────────────────────────────────────────────────────

interface WalkItem {
	dir: string;
	relDir: string;
	relDirFwd: string;
	frames: IgnoreFrame[];
	isRoot: boolean;
}

async function walkConcurrent(
	searchRoot: string,
	pattern: string,
	hidden: boolean,
	respectGitignore: boolean,
	matches: string[],
	hitLimit: { value: boolean },
	counter: { value: number },
	deadlineMs: number,
	skipHomeAtRoot: boolean,
	signal: AbortSignal | undefined,
): Promise<void> {
	const queue: (WalkItem | undefined)[] = [
		{ dir: searchRoot, relDir: "", relDirFwd: "", frames: [], isRoot: true },
	];
	let head = 0;
	let inFlight = 0;
	let finished = false;
	let resolveDone!: () => void;
	const done = new Promise<void>((res) => {
		resolveDone = res;
	});

	const finishIfIdle = () => {
		if (!finished && inFlight === 0 && (head >= queue.length || hitLimit.value || signal?.aborted)) {
			finished = true;
			resolveDone();
		}
	};

	const processDir = async (item: WalkItem): Promise<void> => {
		if (hitLimit.value || signal?.aborted) return;
		if (Date.now() >= deadlineMs || counter.value >= MAX_VISITED_ENTRIES) {
			hitLimit.value = true;
			return;
		}

		const entries = await readdirWithTimeout(item.dir, signal);
		if (!entries || hitLimit.value || signal?.aborted) return;

		let localFrames = item.frames;
		if (respectGitignore) {
			let hasGitignore = false;
			for (let i = 0; i < entries.length; i++) {
				const e = entries[i]!;
				if (e.name === ".gitignore" && !e.isDirectory()) {
					hasGitignore = true;
					break;
				}
			}
			if (hasGitignore) {
				const m = await loadGitignore(item.dir);
				if (m) localFrames = [...item.frames, { relBaseFwd: item.relDirFwd, matchers: m }];
			}
		}

		for (let i = 0; i < entries.length; i++) {
			if (hitLimit.value || signal?.aborted) return;

			if (++counter.value % YIELD_EVERY === 0) {
				if (Date.now() >= deadlineMs || counter.value >= MAX_VISITED_ENTRIES) {
					hitLimit.value = true;
					return;
				}
				await yieldToEventLoop();
				if (hitLimit.value || signal?.aborted) return;
			}

			const entry = entries[i]!;
			const name = entry.name;

			// Hidden gate: when disabled, skip all dot-entries (files + dirs).
			if (!hidden && name.startsWith(".")) continue;

			const isDir = entry.isDirectory();
			const isFile = !isDir && entry.isFile();
			// isDirectory() / isFile() return false for symlinks → symlinks skipped.
			if (!isDir && !isFile) continue;

			// Skip macOS TCC / cache / media directories when globbing from ~ unless targeted.
			if (
				item.isRoot &&
				skipHomeAtRoot &&
				isDir &&
				HOME_SKIP_DIRS.has(name) &&
				!pattern.includes(name)
			) {
				continue;
			}

			// Always prune VCS dirs and massive node_modules dependencies unless explicitly targeted
			if (
				isDir &&
				(VCS_DIRS.has(name) ||
					(name === "node_modules" && !pattern.includes("node_modules")))
			) {
				continue;
			}

			const relPath = item.relDir ? `${item.relDir}${sep}${name}` : name;
			const relFwd =
				sep === "/"
					? relPath
					: item.relDirFwd
						? `${item.relDirFwd}/${name}`
						: name;

			// Drop gitignore'd paths (files and dirs) before any further work.
			if (respectGitignore && localFrames.length > 0 && gitIgnored(relFwd, name, localFrames)) {
				continue;
			}

			const fullPath = `${item.dir}${sep}${name}`;

			if (isDir) {
				queue.push({
					dir: fullPath,
					relDir: relPath,
					relDirFwd: relFwd,
					frames: localFrames,
					isRoot: false,
				});
			} else if (matchesGlob(relPath, pattern)) {
				if (matches.length < MAX_SCAN_MATCHES) {
					matches.push(fullPath);
					if (matches.length >= MAX_SCAN_MATCHES) {
						hitLimit.value = true;
						return;
					}
				}
			}
		}
	};

	const pump = () => {
		if (finished) return;
		if (hitLimit.value || signal?.aborted) {
			finishIfIdle();
			return;
		}
		while (
			inFlight < WALK_CONCURRENCY &&
			head < queue.length &&
			!hitLimit.value &&
			!signal?.aborted
		) {
			const item = queue[head];
			queue[head++] = undefined;
			if (!item) continue;
			inFlight++;
			processDir(item).finally(() => {
				inFlight--;
				pump();
			});
		}
		finishIfIdle();
	};

	pump();
	await done;
}

// ─── Tool implementation ──────────────────────────────────────────────────────

export const globTool: Tool = {
	name: "Glob",
	description:
		'Find files matching a glob pattern (e.g. "src/**/*.ts"). Read-only. ' +
		"Returns matching file paths sorted by modification time (oldest first), " +
		"capped at 100 results. Omit `path` to search the working directory.",
	inputSchema: {
		type: "object",
		properties: {
			pattern: {
				type: "string",
				description: "The glob pattern to match files against",
			},
			path: {
				type: "string",
				description:
					"The directory to search in. Omit to use the working directory " +
					"(do not pass 'undefined' or 'null').",
			},
		},
		required: ["pattern"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,
	zeusEligible: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		// ── input extraction ─────────────────────────────────────────────────
		const pattern =
			typeof input.pattern === "string" ? input.pattern.trim() : "";
		if (!pattern) {
			return { content: "pattern is required and must be a non-empty string", isError: true };
		}
		const rawPath =
			typeof input.path === "string" && input.path.trim() ? input.path.trim() : undefined;

		// ── resolve search root ───────────────────────────────────────────────
		let searchRoot = rawPath ? expandToolPath(rawPath, ctx.cwd) : ctx.cwd;

		if (searchRoot === "/" || searchRoot === "\\" || searchRoot === resolve("/")) {
			return {
				content: `Path cannot be the root filesystem ('/'). To search within the project, omit 'path' or specify a directory within the project (cwd is: ${ctx.cwd}).`,
				isError: true,
			};
		}

		if (rawPath) {
			try {
				if (!(await stat(searchRoot)).isDirectory()) {
					return { content: `Path is not a directory: ${rawPath}`, isError: true };
				}
			} catch {
				return {
					content: `Directory does not exist: ${rawPath}. Note: your current working directory is ${ctx.cwd}.`,
					isError: true,
				};
			}
		}

		// ── handle absolute patterns ──────────────────────────────────────────
		let searchPattern = pattern;
		if (isAbsolute(searchPattern)) {
			const { baseDir, relativePattern } = extractGlobBaseDirectory(searchPattern);
			if (baseDir) {
				// An absolute pattern can resolve its base to the filesystem root
				// ("/*.ts" -> baseDir "/"). Re-apply the root guard here: checking
				// only the initial searchRoot let the base reset it to "/" and walk
				// the whole filesystem.
				if (baseDir === "/" || baseDir === "\\" || baseDir === resolve("/")) {
					return {
						content: `Path cannot be the root filesystem ('/'). To search within the project, omit 'path' or specify a directory within the project (cwd is: ${ctx.cwd}).`,
						isError: true,
					};
				}
				try {
					if (!(await stat(baseDir)).isDirectory()) {
						return { content: `Path is not a directory: ${baseDir}`, isError: true };
					}
				} catch {
					return {
						content: `Directory does not exist: ${baseDir}. Note: your current working directory is ${ctx.cwd}.`,
						isError: true,
					};
				}
				searchRoot = baseDir;
				searchPattern = relativePattern;
			}
		}

		// ── walk ─────────────────────────────────────────────────────────────
		const normRoot = resolve(searchRoot);
		const hidden = globHidden();
		const respectGitignore = !globNoIgnore();
		const matches: string[] = [];
		const hitLimit = { value: false };
		const counter = { value: 0 };
		const deadlineMs = Date.now() + MAX_WALK_MS;
		const skipHomeAtRoot = normRoot === resolve(homedir());

		await walkConcurrent(
			normRoot,
			searchPattern,
			hidden,
			respectGitignore,
			matches,
			hitLimit,
			counter,
			deadlineMs,
			skipHomeAtRoot,
			ctx.signal,
		);

		if (ctx.signal?.aborted) {
			return { content: "Glob search cancelled.", isError: true };
		}

		if (matches.length === 0) {
			return {
				content: hitLimit.value
					? "No files found before reaching scan budget. Pass a narrower `path` or `pattern`."
					: "No files found",
			};
		}

		// ── sort by mtime descending (newest first) ──────────────────────────
		const withMtime: { path: string; mtime: number }[] = new Array(matches.length);
		const statWorkers = Math.min(STAT_CONCURRENCY, matches.length);
		let nextIdx = 0;
		const runStatWorker = async () => {
			while (true) {
				if (ctx.signal?.aborted) return;
				const idx = nextIdx++;
				if (idx >= matches.length) return;
				const p = matches[idx]!;
				let mtime = 0;
				try {
					mtime = (await stat(p)).mtimeMs;
				} catch {
					// raced deletion, treat as oldest
				}
				withMtime[idx] = { path: p, mtime };
			}
		};
		await Promise.all(Array.from({ length: statWorkers }, runStatWorker));
		if (ctx.signal?.aborted) {
			return { content: "Glob search cancelled.", isError: true };
		}
		withMtime.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

		// ── cap + relativize ─────────────────────────────────────────────────
		const truncated = withMtime.length > DEFAULT_LIMIT || hitLimit.value;
		const limited = withMtime
			.slice(0, DEFAULT_LIMIT)
			.map((e) => toRelativePath(e.path, ctx.cwd));

		let output = limited.join("\n");
		if (truncated) {
			output += "\n(Results are truncated. Consider using a more specific path or pattern.)";
		}

		return { content: output };
	},
};
