// Ask patterns: calls that must wait for approval even when their tool is
// allowed (see PermissionConfig.askPatterns). Kept dependency-free so the
// engine and the bot policy builder share one matcher.

import type { AskPattern } from "./types.ts";

const MAX_REGEX_CACHE = 1024;
const toolRegexCache = new Map<string, RegExp | null>();
const matchRegexCache = new Map<string, RegExp | null>();

function getCachedRegex(
	cache: Map<string, RegExp | null>,
	pattern: string,
	flags: string,
): RegExp | null {
	const hit = cache.get(pattern);
	if (hit !== undefined) return hit;
	let compiled: RegExp | null;
	try {
		compiled = new RegExp(pattern, flags);
	} catch {
		compiled = null; // a malformed pattern never matches
	}
	if (cache.size >= MAX_REGEX_CACHE) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(pattern, compiled);
	return compiled;
}

export function askPatternSubject(toolName: string, input: unknown): string {
	if (toolName === "Bash" && input && typeof input === "object") {
		const command = (input as { command?: unknown }).command;
		return typeof command === "string" ? command : "";
	}
	try {
		return JSON.stringify(input) ?? "";
	} catch {
		return "";
	}
}

export function askPatternMatches(p: AskPattern, toolName: string, input: unknown): boolean {
	const toolRe = getCachedRegex(toolRegexCache, p.tool, "");
	if (!toolRe || !toolRe.test(toolName)) return false;
	if (p.match === undefined) return true;
	const matchRe = getCachedRegex(matchRegexCache, p.match, "i");
	if (!matchRe) return false;
	return matchRe.test(askPatternSubject(toolName, input));
}

/**
 * Evaluate a list of AskPatterns, caching compiled regexes and computing the
 * serialized subject at most once across all matching tool patterns.
 */
export function matchAskPatterns(
	patterns: readonly AskPattern[] | undefined,
	toolName: string,
	input: unknown,
): AskPattern | undefined {
	if (!patterns || patterns.length === 0) return undefined;
	let subject: string | undefined;
	for (const p of patterns) {
		const toolRe = getCachedRegex(toolRegexCache, p.tool, "");
		if (!toolRe || !toolRe.test(toolName)) continue;
		if (p.match === undefined) return p;
		const matchRe = getCachedRegex(matchRegexCache, p.match, "i");
		if (!matchRe) continue;
		if (subject === undefined) subject = askPatternSubject(toolName, input);
		if (matchRe.test(subject)) return p;
	}
	return undefined;
}
