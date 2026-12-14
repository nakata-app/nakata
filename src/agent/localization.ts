// Retrieval-based file and symbol localization before editing (B2).
//
// Grounded in Agentless (arXiv 2407.01489: 32.67% SWE-bench Lite @ $0.68/issue):
// Narrowing candidate files/lines from task context before blind editing attacks
// the "agent wanders the tree" failure mode and bounds token spend.
//
// Deterministic, LLM-free, and bounded:
//   - Uses git ls-files or cached file lists (<50ms).
//   - Extracts tokens, identifiers, camelCase/snake_case symbols, and path fragments.
//   - Ranks files by path and token affinity.
//   - Safely fails closed to an empty candidate list if git/file access fails.

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

export interface LocalizationCandidate {
	path: string;
	score: number;
	matchedTokens: string[];
	symbolHints?: string[];
}

export interface LocalizationResult {
	candidates: LocalizationCandidate[];
	formattedGuide: string;
}

export interface LocalizationOptions {
	cwd: string;
	task: string;
	limit?: number;
	fileList?: string[];
	timeoutMs?: number;
	maxCandidates?: number;
	inspectSymbols?: boolean;
}

const STOPWORDS = new Set([
	"a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with",
	"by", "from", "up", "about", "into", "over", "after", "is", "are", "was", "were",
	"be", "been", "being", "have", "has", "had", "do", "does", "did", "can", "could",
	"should", "would", "will", "shall", "may", "might", "must", "it", "its", "that",
	"this", "these", "those", "then", "there", "when", "where", "why", "how", "all",
	"any", "both", "each", "few", "more", "most", "other", "some", "such", "no", "nor",
	"not", "only", "own", "same", "so", "than", "too", "very", "fix", "bug", "issue",
	"error", "problem", "please", "help", "need", "make", "change", "update", "code",
	"task", "test", "check", "file", "repo", "project", "work", "current",
]);

const IGNORED_PATH_SEGMENTS = new Set([
	"node_modules", ".git", "dist", "build", ".svelka", ".nakata", "coverage", ".cache",
	".next", "out", ".output", ".turbo",
]);

const IGNORED_EXTENSIONS = new Set([
	".png", ".jpg", ".jpeg", ".gif", ".ico", ".svg", ".woff", ".woff2", ".ttf", ".eot",
	".lock", ".map", ".min.js", ".min.css", ".pdf", ".zip", ".tar", ".gz",
]);

/**
 * Extracts searchable code tokens from the user's task description:
 * - identifiers, camelCase, snake_case, kebab-case
 * - file paths and extensions (e.g. `src/agent/compaction.ts`)
 * - backticked symbols
 */
function identifierParts(value: string): string[] {
	return value
		.replace(/SQLite(?=[A-Z]|$)/g, "Sqlite")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.split(/[/_.\-\s]+/)
		.map((part) => part.toLowerCase())
		.filter((part) => part.length >= 3 && !STOPWORDS.has(part));
}

export function extractTaskTokens(task: string): {
	rawTokens: string[];
	pathTokens: string[];
	codeTokens: string[];
} {
	if (!task || typeof task !== "string") {
		return { rawTokens: [], pathTokens: [], codeTokens: [] };
	}

	const pathTokens: string[] = [];
	const codeTokens: string[] = [];
	const seenPaths = new Set<string>();
	const seenCode = new Set<string>();
	const seen = new Set<string>();
	const addCode = (value: string): void => {
		const token = value.trim();
		const lower = token.toLowerCase();
		if (token.length < 3 || STOPWORDS.has(lower)) return;
		if (!seenCode.has(lower)) {
			seenCode.add(lower);
			seen.add(lower);
			codeTokens.push(token);
		}
		// Always split, even when the full identifier was added by a backtick or path.
		for (const part of identifierParts(token)) {
			if (!seenCode.has(part)) {
				seenCode.add(part);
				seen.add(part);
				codeTokens.push(part);
			}
		}
	};

	// Capture clean git-relative paths, including compiler and stack-trace references.
	const pathRegex = /(?:^|[\s"'(\x60])((?:\.\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+|(?:\.\/)?[a-zA-Z0-9_-]+\.(?:ts|tsx|js|jsx|py|go|rs|json|md|sh|mjs|cjs))(?::\d+(?::\d+)?|\(\d+,\s*\d+\))?/g;
	let match: RegExpExecArray | null;
	while ((match = pathRegex.exec(task)) !== null) {
		const normalized = match[1]?.trim().replace(/^\.\/+/, "").replace(/(?::\d+(?::\d+)?|\(\d+,\s*\d+\))$/, "");
		if (!normalized) continue;
		const lower = normalized.toLowerCase();
		if (!seenPaths.has(lower)) {
			seenPaths.add(lower);
			seen.add(lower);
			pathTokens.push(normalized);
		}
		const name = basename(normalized).replace(/\.[^.]+$/, "");
		addCode(name);
	}

	const backtickRegex = /\x60([^\x60]+)\x60/g;
	while ((match = backtickRegex.exec(task)) !== null) {
		if (match[1]) addCode(match[1]);
	}

	const identifierRegex = /\b[a-zA-Z][a-zA-Z0-9_.-]{2,}\b/g;
	while ((match = identifierRegex.exec(task)) !== null) {
		addCode(match[0]);
	}

	return { rawTokens: Array.from(seen), pathTokens, codeTokens };
}

/**
 * Lists tracked repository files in cwd using git ls-files.
 * Falls back to an empty list on failure or non-git directories.
 */
const REPO_FILES_CACHE_TTL_MS = 5_000;
const repoFilesCache = new Map<string, { files: string[]; expiresAt: number }>();

export function listRepositoryFiles(cwd: string, timeoutMs = 1500): string[] {
	const now = Date.now();
	const cached = repoFilesCache.get(cwd);
	if (cached && cached.expiresAt > now) return cached.files;
	try {
		const stdout = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
			cwd,
			encoding: "utf8",
			timeout: timeoutMs,
			maxBuffer: 4 * 1024 * 1024,
			stdio: ["pipe", "pipe", "ignore"],
		});
		const files = stdout
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && !isIgnoredPath(line));
		if (repoFilesCache.size > 32) repoFilesCache.clear();
		repoFilesCache.set(cwd, { files, expiresAt: now + REPO_FILES_CACHE_TTL_MS });
		return files;
	} catch {
		return [];
	}
}

/**
 * Checks if a path should be excluded from localization consideration.
 */
export function isIgnoredPath(filePath: string): boolean {
	const ext = extname(filePath).toLowerCase();
	if (IGNORED_EXTENSIONS.has(ext)) return true;

	const parts = filePath.split("/");
	for (const part of parts) {
		if (IGNORED_PATH_SEGMENTS.has(part)) return true;
	}
	return false;
}

/**
 * Scores a candidate file against extracted query tokens.
 */
export function scoreFileCandidate(
	filePath: string,
	pathTokens: string[],
	codeTokens: string[],
	options?: { preferTests?: boolean },
): { score: number; matchedTokens: string[] } {
	let score = 0;
	const matchedTokens: string[] = [];
	const distinctCodeMatches = new Set<string>();
	const lowerPath = filePath.toLowerCase();
	const base = basename(lowerPath);
	const stem = base.replace(/\.[^.]+$/, "");
	const stemSegments = new Set(identifierParts(stem));
	const directorySegments = new Set(filePath.split("/").slice(0, -1).flatMap(identifierParts));

	for (const pt of pathTokens) {
		const lowerPt = pt.replace(/^\.\/+/, "").replace(/(?::\d+(?::\d+)?|\(\d+,\s*\d+\))$/, "").toLowerCase();
		if (lowerPath === lowerPt || lowerPath.endsWith("/" + lowerPt)) {
			score += 150;
			matchedTokens.push(pt);
		} else if (lowerPath.includes(lowerPt)) {
			score += 45;
			matchedTokens.push(pt);
		}
	}

	for (const ct of codeTokens) {
		const token = ct.toLowerCase();
		let weight = 0;
		if (stem === token) weight = 42;
		else if (stemSegments.has(token)) weight = 28;
		else if (directorySegments.has(token)) weight = 11;
		else if (token.length >= 4 && stem.includes(token)) weight = 2;
		else if (token.length >= 4 && lowerPath.includes(token)) weight = 1;
		if (weight > 0) {
			score += weight;
			distinctCodeMatches.add(token);
			matchedTokens.push(ct);
		}
	}

	// Reward multiple independent query terms without letting generic text dominate.
	if (distinctCodeMatches.size >= 2) {
		score += Math.min(24, (distinctCodeMatches.size - 1) * 8);
	}

	const isTestFile = /(?:\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)__tests__(?:\/|$))/i.test(lowerPath);
	const explicitTestPath = pathTokens.some((pt) => /\.(?:test|spec)\.|__tests__\//i.test(pt));
	const preferTests = options?.preferTests || explicitTestPath ||
		codeTokens.some((token) => /^(?:test|tests|testing|spec|specs)$/.test(token.toLowerCase()));
	if (isTestFile && score > 0) {
		score = preferTests ? score * 1.25 + 14 : score * 0.6;
	}
	return { score, matchedTokens: Array.from(new Set(matchedTokens)) };
}

/**
 * Optional shallow symbol scan in a candidate file for matched code tokens.
 * Scans first 1000 lines without full AST parse (<2ms).
 */
interface DeclaredSymbolMatch {
	name: string;
	line: number;
	exact: boolean;
	matchedParts: number;
}

const DECLARATION = /^\s*(?:(?:export|default|declare|abstract|async|public|private|protected|static|readonly|override|pub(?:\([^)]*\))?)\s+)*(?:(?:function\s*\*?\s*|class\s+|interface\s+|type\s+|enum\s+|const\s+|let\s+|def\s+|fn\s+|struct\s+|func\s+(?:\([^)]*\)\s*)?))([A-Za-z_$][\w$]*)/;
const CLASS_DECLARATION = /^\s*(?:(?:export|default|declare|abstract)\s+)*class\s+[A-Za-z_$][\w$]*/;
const CLASS_METHOD = /^\s*(?:(?:public|private|protected|static|override|readonly|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^<>]*>)?\s*\([^)]*\)\s*(?::[^{};]+)?\s*[{;]/;

function matchDeclaredSymbols(absPath: string, targetTokens: string[]): DeclaredSymbolMatch[] {
	const matches: DeclaredSymbolMatch[] = [];
	const targets = Array.from(new Set(targetTokens.map((t) => t.toLowerCase())))
		.filter((t) => t.length >= 4 && !STOPWORDS.has(t));
	const derivedParts = new Set(targetTokens.filter((token) => identifierParts(token).length > 1)
		.flatMap(identifierParts));
	if (targets.length === 0) return matches;
	try {
		const stats = statSync(absPath);
		if (!stats.isFile() || stats.size > 250_000) return matches;
		const lines = readFileSync(absPath, "utf8").split("\n", 1000);
		const seenNames = new Set<string>();
		let braceDepth = 0;
		let classDepth: number | null = null;

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			const declaration = line.match(DECLARATION);
			const method = !declaration && classDepth !== null && braceDepth === classDepth
				? line.match(CLASS_METHOD)
				: null;
			const name = declaration?.[1] ?? method?.[1];
			if (name && !seenNames.has(name.toLowerCase())) {
				const lowerName = name.toLowerCase();
				const exact = targets.includes(lowerName) && !derivedParts.has(lowerName);
				const matchedParts = targets.filter((token) =>
					lowerName.includes(token) && !(token === lowerName && derivedParts.has(token))).length;
				if (exact || matchedParts > 0) {
					seenNames.add(lowerName);
					matches.push({ name, line: i + 1, exact, matchedParts });
				}
			}
			if (CLASS_DECLARATION.test(line) && line.includes("{")) {
				classDepth = braceDepth + 1;
			}
			braceDepth += (line.match(/{/g)?.length ?? 0) - (line.match(/}/g)?.length ?? 0);
			if (classDepth !== null && braceDepth < classDepth) classDepth = null;
		}
	} catch {
		// Symbol hints are optional and never block localization.
	}
	return matches.sort((a, b) => Number(b.exact) - Number(a.exact) ||
		b.matchedParts - a.matchedParts || a.line - b.line).slice(0, 4);
}

export function findSymbolHints(absPath: string, targetTokens: string[]): string[] {
	return matchDeclaredSymbols(absPath, targetTokens)
		.map((symbol) => "L" + symbol.line + ": " + symbol.name);
}

/**
 * Main localization entrypoint.
 * Retrieves top candidate files/symbols for a task.
 */
export function localizeTask(options: LocalizationOptions): LocalizationResult {
	const cwd = resolve(options.cwd);
	const task = options.task;
	const limit = Math.max(1, Math.min(options.limit ?? 4, 10));

	const { pathTokens, codeTokens } = extractTaskTokens(task);
	if (pathTokens.length === 0 && codeTokens.length === 0) {
		return { candidates: [], formattedGuide: "" };
	}

	const files = options.fileList ?? listRepositoryFiles(cwd, options.timeoutMs ?? 1500);
	if (files.length === 0) {
		return { candidates: [], formattedGuide: "" };
	}

	const preferTests = /\b(?:tests?|testing|specs?)\b/i.test(task) ||
		pathTokens.some((token) => /\.(?:test|spec)\.|__tests__\//i.test(token));
	const scored: LocalizationCandidate[] = [];
	for (const file of files) {
		const { score, matchedTokens } = scoreFileCandidate(file, pathTokens, codeTokens, { preferTests });
		if (score > 0) {
			scored.push({ path: file, score, matchedTokens });
		}
	}

	scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

	if (options.inspectSymbols !== false) {
		const shortlistSize = Math.min(scored.length, Math.max(limit * 3, 12));
		const scanStart = performance.now();
		for (const cand of scored.slice(0, shortlistSize)) {
			if (performance.now() - scanStart >= 15) break;
			const matches = matchDeclaredSymbols(join(cwd, cand.path), codeTokens);
			if (matches.length > 0) {
				cand.symbolHints = matches.map((m) => "L" + m.line + ": " + m.name);
				const exact = matches.filter((m) => m.exact).length;
				const partial = matches.filter((m) => !m.exact).length;
				cand.score += (exact > 0 ? 170 + Math.min(exact - 1, 2) * 25 : 0) +
					Math.min(partial, 3) * 22;
			}
		}
		scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
	}
	const top = scored.slice(0, limit);

	let formattedGuide = "";
	if (top.length > 0) {
		const lines = [
			"# Code Localization Candidates (B2 Agentless)",
			"Target files most relevant to this task based on path and token affinity:",
		];
		for (const cand of top) {
			const reasons = cand.matchedTokens.slice(0, 3).join(", ");
			const symbolInfo = cand.symbolHints && cand.symbolHints.length > 0
				? ` (symbols: ${cand.symbolHints.slice(0, 2).join(", ")})`
				: "";
			lines.push(`- ${cand.path} [matched: ${reasons}]${symbolInfo}`);
		}
		lines.push("Inspect these files first before performing broader tree exploration.");
		formattedGuide = lines.join("\n");
	}

	return {
		candidates: top,
		formattedGuide,
	};
}
