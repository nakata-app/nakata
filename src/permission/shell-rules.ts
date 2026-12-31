// Svelka shell-command permission-rule matching.
// Deny and ask consider split and embedded commands. Allow rules use a
// conservative subset of shell syntax and preserve explicit literal approvals.

import { homedir } from "node:os";
import { posix } from "node:path";
import { toSlash, isAbsSlash } from "./auto-mode.ts";

// ── Bounded caches ────────────────────────────────────────────────────────────

const MAX_CACHE_ENTRIES = 2048;
const MAX_GRABBY_CACHE_ENTRIES = 16;

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, max = MAX_CACHE_ENTRIES): void {
	if (cache.size >= max) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
}

// ── Rule types ───────────────────────────────────────────────────────────────

export type ShellRuleKind =
	| { type: "exact"; command: string }
	| { type: "prefix"; prefix: string }
	| { type: "wildcard"; pattern: string };

type CompiledShellRule =
	| { type: "exact"; command: string }
	| { type: "prefix"; prefix: string; prefixSpace: string; xargsPrefix: string; xargsPrefixSpace: string }
	| CompiledWildcard;

interface CompiledWildcard {
	type: "wildcard";
	pattern: string;
	fragments: readonly string[];
	prefix: string;
	literal: string;
	stars: number;
	trailingSpaceNoLiteral: boolean;
}

interface CompiledRuleEntry {
	kind: ShellRuleKind;
	compiled: CompiledShellRule;
}

// ── Command splitting ─────────────────────────────────────────────────────────

type Quote = "'" | '"' | "ansi" | undefined;

function nextQuote(quote: Quote, char: string): Quote {
	if (quote) return char === (quote === "ansi" ? "'" : quote) ? undefined : quote;
	return char === "'" || char === '"' ? char : undefined;
}

function isHorizontalSpace(char: string | undefined): boolean {
	return char === " " || char === "\t";
}

function isLineBreak(char: string | undefined): boolean {
	return char === "\n" || char === "\r";
}

interface EmbeddedSpan {
	bodyStart: number;
	end: number;
}

interface SubstitutionFrame {
	start: number;
	bodyStart: number;
	closer: ")" | "`";
	resumeQuote: Quote;
}

const EMPTY_SPANS = new Map<number, EmbeddedSpan>();

/** Quote-preserving offsets for outer substitutions. Each nested body is scanned
 * later within the extraction budget. A stack keeps balancing iterative. */
function substitutionSpans(command: string): Map<number, EmbeddedSpan> {
	if (!command.includes("(") && !command.includes("`")) return EMPTY_SPANS;
	const spans = new Map<number, EmbeddedSpan>();
	const stack: SubstitutionFrame[] = [];
	let quote: Quote;
	for (let i = 0; i < command.length; i++) {
		const char = command[i]!;
		const next = command[i + 1];
		if (char === "\\" && quote !== "'") {
			i++;
			continue;
		}
		const frame = stack.at(-1);
		if (frame && char === frame.closer && (!quote || (char === "`" && quote === '"'))) {
			stack.pop();
			quote = frame.resumeQuote;
			if (stack.length === 0) spans.set(frame.start, { bodyStart: frame.bodyStart, end: i + 1 });
			continue;
		}
		if (!quote && char === "$" && next === "'") {
			quote = "ansi";
			i++;
			continue;
		}
		if (quote === "'" || quote === "ansi" || char === "'" || char === '"') {
			quote = nextQuote(quote, char);
			continue;
		}
		const substitution =
			next === "(" && (char === "$" || (!quote && (char === "<" || char === ">")));
		const group = !quote && char === "(" && frame?.closer === ")";
		if (substitution || group || char === "`") {
			const bodyStart = i + (substitution ? 2 : 1);
			stack.push({ start: i, bodyStart, closer: char === "`" ? "`" : ")", resumeQuote: quote });
			quote = undefined;
			i = bodyStart - 1;
		}
	}
	return spans;
}

function shellWordEnd(
	text: string,
	start: number,
	spans: Map<number, EmbeddedSpan>,
	redirectTarget = false,
): number {
	let quote: Quote;
	let i = start;
	while (i < text.length) {
		const char = text[i]!;
		const span = spans.get(i);
		if (span) {
			i = span.end;
			continue;
		}
		if (char === "\\" && quote !== "'" && i + 1 < text.length) {
			i += 2;
			continue;
		}
		if (!quote && char === "$" && text[i + 1] === "'") {
			quote = "ansi";
			i += 2;
			continue;
		}
		if (!quote && (isHorizontalSpace(char) || isLineBreak(char) || (redirectTarget && ";|&<>".includes(char)))) {
			break;
		}
		quote = nextQuote(quote, char);
		i++;
	}
	return i;
}

interface ShellSplit {
	parts: string[];
	hasSeparator: boolean;
	hasPipeOrBackground: boolean;
}

function splitShell(command: string, spans?: Map<number, EmbeddedSpan>): ShellSplit {
	const parts: string[] = [];
	let hasSeparator = false;
	let hasPipeOrBackground = false;
	if (command.includes("<<")) {
		const part = command.trim();
		return { parts: part ? [part] : [], hasSeparator, hasPipeOrBackground };
	}
	const resolvedSpans = spans ?? substitutionSpans(command);

	const chunks: string[] = [];
	let chunkStart = 0;
	let quote: Quote;
	let wordStart = true;
	let i = 0;
	const flush = (at: number) => {
		let part: string;
		if (chunks.length === 0) {
			part = command.slice(chunkStart, at).trim();
		} else {
			if (at > chunkStart) chunks.push(command.slice(chunkStart, at));
			part = chunks.join("").trim();
			chunks.length = 0;
		}
		if (part) parts.push(part);
	};

	while (i < command.length) {
		const char = command[i]!;
		const next = command[i + 1];
		const span = resolvedSpans.get(i);
		if (span) {
			wordStart = false;
			i = span.end;
			continue;
		}
		if (char === "\\" && quote !== "'" && next !== undefined) {
			if (!quote && next === "\n") {
				if (i > chunkStart) chunks.push(command.slice(chunkStart, i));
				chunkStart = i + 2;
				i += 2;
				continue;
			}
			i += 2;
			wordStart = false;
			continue;
		}
		if (!quote && char === "$" && next === "'") {
			quote = "ansi";
			i += 2;
			wordStart = false;
			continue;
		}
		if (quote || char === "'" || char === '"') {
			quote = nextQuote(quote, char);
			i++;
			wordStart = false;
			continue;
		}

		const fd = wordStart && (char === "1" || char === "2") && next === ">";
		const both = char === "&" && next === ">";
		if (char === ">" || fd || both) {
			if (i > chunkStart) chunks.push(command.slice(chunkStart, i));
			let target = i + (fd || both ? 2 : 1);
			const modifier = command[target];
			if (modifier === ">" || (!both && (modifier === "&" || modifier === "|"))) target++;
			while (isHorizontalSpace(command[target])) target++;
			i = shellWordEnd(command, target, resolvedSpans, true);
			chunkStart = i;
			wordStart = true;
			continue;
		}

		if (char === ";" || char === "|" || char === "&" || isLineBreak(char)) {
			const and = char === "&" && next === "&";
			hasSeparator = true;
			hasPipeOrBackground ||= char === "|" || (char === "&" && !and);
			flush(i);
			i += and || (char === "|" && next === "|") ? 2 : 1;
			chunkStart = i;
			wordStart = true;
			continue;
		}

		wordStart = isHorizontalSpace(char);
		i++;
	}
	flush(command.length);
	return { parts, hasSeparator, hasPipeOrBackground };
}

/** Split command lists while preserving quoted words and removing output redirects. */
export function splitCommand(command: string): string[] {
	return splitShell(command).parts;
}

function hasUnsafeAllowSyntax(command: string): boolean {
	// Horizontal tabs are ordinary shell whitespace. Other controls keep the
	// command out of implicit approval, including those at the ends of the text.
	if (/[\x00-\x08\x0a-\x1f\x7f-\x9f`]|\$\(|[<>]\(|\$'|<</.test(command)) return true;
	let quote: Quote;
	for (let i = 0; i < command.length; i++) {
		const char = command[i]!;
		if (char === "\\" && quote !== "'") {
			if (++i === command.length) return true;
		} else {
			quote = nextQuote(quote, char);
		}
	}
	return quote !== undefined;
}

export function isCompoundCommand(command: string): boolean {
	if (hasUnsafeAllowSyntax(command)) return true;
	const { parts, hasSeparator } = splitShell(command);
	return hasSeparator || parts.some((part) => /[;|&]/.test(part));
}

// ── Wrapper/env stripping ─────────────────────────────────────────────────────

// Safe env vars: display/locale/build toggles that cannot execute code.
const SAFE_ENV_VARS = new Set([
	"GOEXPERIMENT", "GOOS", "GOARCH", "CGO_ENABLED", "GO111MODULE",
	"RUST_BACKTRACE", "RUST_LOG",
	"NODE_ENV",
	"PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE",
	"PYTEST_DISABLE_PLUGIN_AUTOLOAD", "PYTEST_DEBUG",
	"LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_TIME", "CHARSET",
	"TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "TZ",
	"LS_COLORS", "LSCOLORS", "GREP_COLOR", "GREP_COLORS", "GCC_COLORS",
	"TIME_STYLE", "BLOCK_SIZE", "BLOCKSIZE",
]);

// SECURITY: horizontal whitespace only (\s would match newlines = command separators).
const SAFE_ENV_PATTERN = /([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_./:-]+)[ \t]+/y;

const SAFE_WRAPPER_PATTERNS = [
	/timeout[ \t]+(?:(?:--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)=[A-Za-z0-9_.+-]+|--(?:kill-after|signal)[ \t]+[A-Za-z0-9_.+-]+|-v|-[ks][ \t]+[A-Za-z0-9_.+-]+|-[ks][A-Za-z0-9_.+-]+)[ \t]+)*(?:--[ \t]+)?\d+(?:\.\d+)?[smhd]?[ \t]+/y,
	/time[ \t]+(?:--[ \t]+)?/y,
	/nice(?:[ \t]+-n[ \t]+-?\d+|[ \t]+-\d+)?[ \t]+(?:--[ \t]+)?/y,
	/stdbuf(?:[ \t]+-[ioe][LN0-9]+)+[ \t]+(?:--[ \t]+)?/y,
	/nohup[ \t]+(?:--[ \t]+)?/y,
] as const;

function stripCommentLines(command: string): string {
	if (!command.includes("\n") && !command.includes("\r")) return command;
	const lines = command.split(/(\r\n|\r|\n)/);
	const kept: string[] = [];
	let ending = "";
	let quote: Quote;
	let continued = false;
	for (let index = 0; index < lines.length; index += 2) {
		const line = lines[index]!;
		if (!quote && !continued && (line.trim() === "" || line.trimStart().startsWith("#"))) continue;
		if (kept.length > 0) kept.push(ending);
		kept.push(line);
		ending = lines[index + 1] ?? "";

		let wordStart = !continued;
		continued = false;
		for (let i = 0; i < line.length; i++) {
			const char = line[i]!;
			if (char === "\\" && quote !== "'") {
				continued = i + 1 === line.length;
				i++;
				wordStart = false;
				continue;
			}
			if (!quote && char === "#" && wordStart) break;
			if (!quote && char === "$" && line[i + 1] === "'") {
				quote = "ansi";
				i++;
			} else {
				quote = nextQuote(quote, char);
			}
			wordStart = !quote && (isHorizontalSpace(char) || ";|&".includes(char));
		}
	}
	return kept.length === 0 ? command : kept.join("");
}

/** Strip safe assignments first, then wrappers, using one cursor per phase. */
export function stripSafeWrappers(command: string): string {
	const text = stripCommentLines(command);
	let start = 0;
	while (start < text.length) {
		SAFE_ENV_PATTERN.lastIndex = start;
		const assignment = SAFE_ENV_PATTERN.exec(text);
		if (!assignment?.[1] || !SAFE_ENV_VARS.has(assignment[1])) break;
		start = SAFE_ENV_PATTERN.lastIndex;
	}
	while (start < text.length) {
		const wrapper = SAFE_WRAPPER_PATTERNS.find((pattern) => {
			pattern.lastIndex = start;
			return pattern.test(text);
		});
		if (!wrapper) break;
		start = wrapper.lastIndex;
	}
	return text.slice(start).trim();
}

// The value alternatives start with disjoint characters; expansions are left
// in place because their runtime value cannot be inspected statically.
const ALL_ENV_PATTERN =
	/[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=(?:'[^'\n\r]*'|"(?:\\.|[^"$`\\\n\r])*"|\\.|[^ \t\n\r$`;|&()<>\\'"])+[ \t]+/y;

export function stripAllLeadingEnvVars(command: string): string {
	const text = stripCommentLines(command);
	let start = 0;
	while (start < text.length) {
		ALL_ENV_PATTERN.lastIndex = start;
		if (!ALL_ENV_PATTERN.test(text)) break;
		start = ALL_ENV_PATTERN.lastIndex;
	}
	return text.slice(start).trim();
}

const MAX_WRAPPER_CANDIDATES = 64;

// ── Rule parsing ──────────────────────────────────────────────────────────────

const shellRuleCache = new Map<string, CompiledRuleEntry>();
const wildcardPatternCache = new Map<string, CompiledWildcard>();

function compileWildcardPattern(pattern: string): CompiledWildcard {
	const cached = wildcardPatternCache.get(pattern);
	if (cached) return cached;

	const trimmed = pattern.trim();
	const fragments: string[] = [];
	let literal = "";
	let stars = 0;
	let previousStar = false;
	for (let i = 0; i < trimmed.length; i++) {
		const char = trimmed[i]!;
		const next = trimmed[i + 1];
		if (char === "*") {
			if (!previousStar) fragments.push(literal);
			literal = "";
			previousStar = true;
			stars++;
			continue;
		}
		if (char === "\\" && (next === "*" || next === "\\")) {
			literal += next;
			i++;
		} else {
			literal += char;
		}
		previousStar = false;
	}

	const prefix = fragments[0] ?? "";
	const compiled: CompiledWildcard = {
		type: "wildcard",
		pattern,
		fragments,
		prefix,
		literal,
		stars,
		trailingSpaceNoLiteral: stars === 1 && !literal && prefix.endsWith(" "),
	};
	setBoundedCache(wildcardPatternCache, pattern, compiled);
	return compiled;
}

function getCompiledRuleEntry(content: string): CompiledRuleEntry {
	const cached = shellRuleCache.get(content);
	if (cached) return cached;

	let entry: CompiledRuleEntry;
	const prefixMatch = content.match(/^(.+):\*$/);
	if (prefixMatch?.[1]) {
		const prefix = prefixMatch[1];
		const xargsPrefix = `xargs ${prefix}`;
		entry = {
			kind: { type: "prefix", prefix },
			compiled: {
				type: "prefix",
				prefix,
				prefixSpace: `${prefix} `,
				xargsPrefix,
				xargsPrefixSpace: `${xargsPrefix} `,
			},
		};
	} else if (hasWildcards(content)) {
		entry = {
			kind: { type: "wildcard", pattern: content },
			compiled: compileWildcardPattern(content),
		};
	} else {
		entry = {
			kind: { type: "exact", command: content },
			compiled: { type: "exact", command: content },
		};
	}
	setBoundedCache(shellRuleCache, content, entry);
	return entry;
}

/** "npm:*" → prefix "npm"; "git *" → wildcard; otherwise exact. */
export function parseShellRule(content: string): ShellRuleKind {
	return getCompiledRuleEntry(content).kind;
}

/**
 * Whether a pattern has unescaped wildcards (excluding legacy :* prefix form).
 */
export function hasWildcards(pattern: string): boolean {
	if (pattern.endsWith(":*")) return false;
	for (let i = 0; i < pattern.length; i++) {
		if (pattern[i] === "*") {
			let bs = 0;
			let j = i - 1;
			while (j >= 0 && pattern[j] === "\\") { bs++; j--; }
			if (bs % 2 === 0) return true;
		}
	}
	return false;
}

function matchCompiledWildcard(compiled: CompiledWildcard, command: string): boolean {
	if (compiled.stars === 0) return command === compiled.literal;
	if (compiled.trailingSpaceNoLiteral && command === compiled.prefix.slice(0, -1)) return true;
	const end = command.length - compiled.literal.length;
	if (
		compiled.prefix.length > end ||
		!command.startsWith(compiled.prefix) ||
		!command.endsWith(compiled.literal)
	) {
		return false;
	}

	let cursor = compiled.prefix.length;
	const fragments = compiled.fragments;
	for (let i = 1; i < fragments.length; i++) {
		const frag = fragments[i]!;
		if (frag.length === 0 || cursor + frag.length > end) return false;
		const idx = command.indexOf(frag, cursor);
		if (idx === -1 || idx + frag.length > end) return false;
		cursor = idx + frag.length;
	}
	return true;
}

/** Match literal fragments separated by stars, including escaped stars and slashes. */
export function matchWildcardPattern(pattern: string, command: string): boolean {
	return matchCompiledWildcard(compileWildcardPattern(pattern), command);
}

/**
 * Whether ONE candidate matches a prefix rule.
 * Word-boundary check: "ls" never matches "lsof".
 * Also matches "xargs <prefix> ..." form.
 */
function prefixMatchesCandidate(
	rule: Extract<CompiledShellRule, { type: "prefix" }>,
	cmd: string,
): boolean {
	if (cmd === rule.prefix) return true;
	if (cmd.startsWith(rule.prefixSpace)) return true;
	if (cmd === rule.xargsPrefix) return true;
	if (cmd.startsWith(rule.xargsPrefixSpace)) return true;
	return false;
}

/** Whether ONE candidate matches the rule (any type). */
function candidateMatchesRule(rule: CompiledShellRule, candidate: string): boolean {
	switch (rule.type) {
		case "exact": return rule.command === candidate;
		case "prefix": return prefixMatchesCandidate(rule, candidate);
		case "wildcard": return matchCompiledWildcard(rule, candidate);
	}
}

/**
 * Allow-shaped match of a single split subcommand.
 * Strips safe wrappers and re-checks for compound operators (reference guard).
 */
function subcommandMatchesAllowRule(rule: CompiledShellRule, sub: string): boolean {
	if (isCompoundCommand(sub)) return false;
	if (candidateMatchesRule(rule, sub)) return true;
	const stripped = stripSafeWrappers(sub);
	return stripped !== sub && !isCompoundCommand(stripped) && candidateMatchesRule(rule, stripped);
}

// ── Embedded commands for deny/ask ──────────────────────────────────────────

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const RUNS_REST = new Set([
	"eval", "command", "exec", "builtin", "busybox", "env", "xargs", "nohup",
	"setsid", "ionice", "doas", "sudo",
]);
const MAX_EMBEDDED_DEPTH = 8;
const MAX_EMBEDDED_COMMANDS = 128;

function isWhitespaceCode(c: number): boolean {
	return (
		c === 32 ||
		c === 9 ||
		c === 10 ||
		c === 13 ||
		c === 11 ||
		c === 12 ||
		c === 0x00a0 ||
		(c >= 0x2000 && c <= 0x200a) ||
		c === 0x1680 ||
		c === 0x2028 ||
		c === 0x2029 ||
		c === 0x202f ||
		c === 0x205f ||
		c === 0x3000 ||
		c === 0xfeff
	);
}

function basenameLeadingCommand(cmd: string): string {
	let ws = 0;
	while (ws < cmd.length && !isWhitespaceCode(cmd.charCodeAt(ws))) ws++;
	if (ws === 0) return cmd;
	const slash = cmd.lastIndexOf("/", ws - 1);
	if (slash === -1) return cmd;
	return cmd.slice(slash + 1);
}

const ANSI_ESCAPES: Record<string, string> = {
	a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
	"\\": "\\", "'": "'", '"': '"', "?": "?", "\n": "",
};

function decodeAnsiQuote(text: string): string {
	return text.replace(/\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/g, (
		match: string, hex: string | undefined, shortUnicode: string | undefined,
		longUnicode: string | undefined, octal: string | undefined, char: string | undefined,
	) => {
		const digits = hex ?? shortUnicode ?? longUnicode ?? octal;
		if (digits === undefined) return ANSI_ESCAPES[char ?? ""] ?? match;
		const point = Number.parseInt(digits, octal === undefined ? 16 : 8);
		return point <= 0x10ffff ? String.fromCodePoint(octal === undefined ? point : point & 0xff) : match;
	});
}

/** Aggressive word normalization for deny/ask. Only raw syntax is re-split. */
export function deobfuscateShellWord(cmd: string): string {
	if (
		!cmd.includes("$") &&
		!cmd.includes("\\") &&
		!cmd.includes("'") &&
		!cmd.includes('"')
	) {
		return cmd.replace(/[ \t]+/g, " ").trim();
	}
	return cmd
		.replace(/\$\{IFS\}|\$IFS(?![A-Za-z0-9_])/g, " ")
		.replace(/\\([\s\S])|\$'((?:\\[\s\S]|[^'\\])*)'|['"]/g, (_source, escaped, ansi) => {
			if (ansi !== undefined) return decodeAnsiQuote(ansi);
			return escaped === "\n" ? "" : (escaped ?? "");
		})
		.replace(/[ \t]+/g, " ")
		.trim();
}

/** Remove one shell word's outer quoting while retaining nested payload syntax. */
function unquoteShellWord(word: string): string {
	if (
		!word.includes("'") &&
		!word.includes('"') &&
		!word.includes("\\") &&
		!word.includes("$")
	) {
		return word;
	}
	let quote: Quote;
	const parts: string[] = [];
	let chunkStart = 0;
	const ansi = /\$'((?:\\[\s\S]|[^'\\])*)'/y;
	for (let i = 0; i < word.length; i++) {
		const char = word[i]!;
		const next = word[i + 1];
		if (!quote && char === "$" && next === "'") {
			ansi.lastIndex = i;
			const quoted = ansi.exec(word);
			if (quoted) {
				if (i > chunkStart) parts.push(word.slice(chunkStart, i));
				parts.push(decodeAnsiQuote(quoted[1]!));
				chunkStart = ansi.lastIndex;
				i = ansi.lastIndex - 1;
				continue;
			}
		}
		if (char === "\\" && next !== undefined && (!quote || (quote === '"' && '$"`\\\n'.includes(next)))) {
			if (i > chunkStart) parts.push(word.slice(chunkStart, i));
			chunkStart = next === "\n" ? i + 2 : i + 1;
			i++;
		} else {
			const after = nextQuote(quote, char);
			if (after !== quote) {
				if (i > chunkStart) parts.push(word.slice(chunkStart, i));
				chunkStart = i + 1;
			}
			quote = after;
		}
	}
	if (chunkStart === 0) return word;
	if (chunkStart < word.length) parts.push(word.slice(chunkStart));
	return parts.join("");
}

interface ShellWord {
	start: number;
	end: number;
	value: string;
}

function* shellWords(text: string, precomputedSpans?: Map<number, EmbeddedSpan>): Generator<ShellWord, void> {
	const spans = precomputedSpans ?? substitutionSpans(text);
	let start = 0;
	while (start < text.length) {
		while (isHorizontalSpace(text[start]) || isLineBreak(text[start])) start++;
		if (start === text.length || text[start] === "#") break;
		const end = shellWordEnd(text, start, spans);
		yield { start, end, value: unquoteShellWord(text.slice(start, end)) };
		start = end;
	}
}

function interpreterCommand(words: Generator<ShellWord, void>): string | undefined {
	for (const word of words) {
		const flag = word.value;
		if (flag === "--" || !flag.startsWith("-") || flag === "-") break;
		if (/^(?:--command|-[a-zA-Z]*c[a-zA-Z]*)$/.test(flag)) return words.next().value?.value;
		if (flag.startsWith("--command=")) return flag.slice("--command=".length);
		if (flag === "-O" || flag === "-o" || flag === "--rcfile" || flag === "--init-file") words.next();
	}
	return undefined;
}

const WRAPPER_VALUE_OPTIONS = new Set([
	"--unset", "--chdir", "--argv0", "--user", "--group", "--replace",
	"--max-args", "--max-lines", "--max-procs", "--arg-file", "--max-chars",
]);

function stripWrapperToCommand(text: string, wrapper: string, words: Generator<ShellWord, void>): string | undefined {
	if (wrapper === "eval") return Array.from(words, (word) => word.value).join(" ");
	for (const word of words) {
		const flag = word.value;
		if (flag === "--") {
			const target = words.next().value;
			return target === undefined ? undefined : text.slice(target.start);
		}
		if (wrapper === "env") {
			if (flag === "-S" || flag === "--split-string") {
				const value = words.next().value;
				return value === undefined ? undefined : value.value + text.slice(value.end);
			}
			if (flag.startsWith("-S") && flag.length > 2) return flag.slice(2) + text.slice(word.end);
			if (flag.startsWith("--split-string=")) return flag.slice("--split-string=".length) + text.slice(word.end);
		}
		if (flag.startsWith("-") && flag !== "-") {
			if (/^-[InLPsueEaCg]$/.test(flag) || WRAPPER_VALUE_OPTIONS.has(flag)) words.next();
		} else if (wrapper !== "xargs" || !flag.includes("{}")) {
			return text.slice(word.start);
		}
	}
	return undefined;
}

interface EmbeddedCommands {
	entries: { command: string; parts: string[] }[];
	rootParts: string[];
	limited: boolean;
}

function extractEmbeddedCommands(command: string): EmbeddedCommands {
	const entries: { command: string; parts: string[] }[] = [];
	let rootParts: string[] = [];
	const seen = new Set([command]);
	const queue = [{ text: command, depth: 0, entryIdx: -1 }];
	let limited = false;
	for (const { text, depth, entryIdx } of queue) {
		const add = (candidate: string | undefined) => {
			const trimmed = candidate?.trim();
			if (!trimmed || seen.has(trimmed)) return;
			if (depth >= MAX_EMBEDDED_DEPTH || entries.length >= MAX_EMBEDDED_COMMANDS) {
				limited = true;
				return;
			}
			const idx = entries.length;
			entries.push({ command: trimmed, parts: [] });
			seen.add(trimmed);
			queue.push({ text: trimmed, depth: depth + 1, entryIdx: idx });
		};

		const spans = substitutionSpans(text);
		for (const { bodyStart, end } of spans.values()) {
			add(text.slice(bodyStart, end - 1));
			if (limited) return { entries, rootParts, limited };
		}

		if (text.includes("<<")) {
			const heredoc = /<<(-?)[ \t]*(['"]?)(\w+)\2[ \t]*(?:\r\n|\r|\n)/.exec(text);
			if (heredoc) {
				const body = text.slice(heredoc.index + heredoc[0].length);
				for (const line of body.split(/\r\n|\r|\n/)) {
					if ((heredoc[1] ? line.replace(/^\t+/, "") : line) === heredoc[3]) break;
					add(line);
					if (limited) return { entries, rootParts, limited };
				}
			}
		}

		const parts = splitShell(text, spans).parts;
		if (entryIdx === -1) rootParts = parts;
		else entries[entryIdx]!.parts = parts;

		for (const sub of parts) {
			const source = stripSafeWrappers(stripAllLeadingEnvVars(sub));
			const words = shellWords(source, source === text ? spans : undefined);
			const leading = words.next().value;
			if (!leading) continue;
			const wrapper = leading.value.slice(leading.value.lastIndexOf("/") + 1);
			if (SHELL_INTERPRETERS.has(wrapper)) add(interpreterCommand(words));
			else if (RUNS_REST.has(wrapper)) add(stripWrapperToCommand(source, wrapper, words));
			if (limited) return { entries, rootParts, limited };
		}
	}
	return { entries, rootParts, limited };
}

// ── Prepared Shell Command (single-pass per checkPermission) ──────────────────

interface PreparedGrabbyCommand {
	alwaysMatches: boolean;
	variants: string[];
}

export interface PreparedShellCommand {
	readonly raw: string;
	readonly trimmed: string;
	grabby?: PreparedGrabbyCommand;
	hasNull?: boolean;
	hasUnsafeAllow?: boolean;
	trimmedSplit?: ShellSplit;
	rawSplit?: ShellSplit;
}

const grabbyCommandCache = new Map<string, PreparedGrabbyCommand>();

function prepareGrabbyCommand(trimmedCmd: string): PreparedGrabbyCommand {
	const cached = grabbyCommandCache.get(trimmedCmd);
	if (cached) return cached;

	const checked = new Set<string>();
	const variantSet = new Set<string>();
	let alwaysMatches = false;

	const collectGrabbyVariants = (base: string): boolean => {
		const local = new Set([base]);
		for (const candidate of local) {
			variantSet.add(candidate);
			const basename = basenameLeadingCommand(candidate);
			if (basename !== candidate) variantSet.add(basename);
			local.add(stripAllLeadingEnvVars(candidate));
			local.add(stripSafeWrappers(candidate));
			if (local.size > MAX_WRAPPER_CANDIDATES) {
				alwaysMatches = true;
				return true;
			}
		}
		return false;
	};

	const consider = (source: string): boolean => {
		const candidate = source.trim();
		if (!candidate || checked.has(candidate)) return false;
		checked.add(candidate);
		if (collectGrabbyVariants(candidate)) return true;
		const deobfuscated = deobfuscateShellWord(candidate);
		return deobfuscated !== candidate && collectGrabbyVariants(deobfuscated);
	};

	// Extract embedded commands and root split parts in a single pass.
	// Note: if trimmedCmd is empty, consider("") returns false and splitShell("") is [].
	if (consider(trimmedCmd)) {
		// Even if consider(trimmedCmd) hit MAX_WRAPPER_CANDIDATES, alwaysMatches is true.
		const result: PreparedGrabbyCommand = {
			alwaysMatches,
			variants: alwaysMatches ? [] : Array.from(variantSet),
		};
		if (!alwaysMatches) {
			// Still need rootParts + embedded in case alwaysMatches wasn't triggered (actually consider only returns true if alwaysMatches!).
		}
		if (trimmedCmd.length <= 65536) {
			setBoundedCache(grabbyCommandCache, trimmedCmd, result, MAX_GRABBY_CACHE_ENTRIES);
		}
		return result;
	}

	const embedded = extractEmbeddedCommands(trimmedCmd);
	let exhausted = embedded.limited;
	if (!exhausted) {
		for (const part of embedded.rootParts) {
			if (consider(part)) {
				exhausted = true;
				break;
			}
		}
	}
	if (!exhausted) {
		for (const entry of embedded.entries) {
			if (consider(entry.command)) {
				exhausted = true;
				break;
			}
			for (const part of entry.parts) {
				if (consider(part)) {
					exhausted = true;
					break;
				}
			}
			if (exhausted) break;
		}
	}

	const result: PreparedGrabbyCommand = {
		alwaysMatches: exhausted || alwaysMatches,
		variants: exhausted || alwaysMatches ? [] : Array.from(variantSet),
	};
	if (trimmedCmd.length <= 65536) {
		setBoundedCache(grabbyCommandCache, trimmedCmd, result, MAX_GRABBY_CACHE_ENTRIES);
	}
	return result;
}

export function prepareShellCommand(command: string): PreparedShellCommand {
	return {
		raw: command,
		trimmed: command.trim(),
	};
}

function getPreparedGrabby(prepared: PreparedShellCommand): PreparedGrabbyCommand {
	if (!prepared.grabby) prepared.grabby = prepareGrabbyCommand(prepared.trimmed);
	return prepared.grabby;
}

function getHasUnsafeAllow(prepared: PreparedShellCommand): boolean {
	if (prepared.hasUnsafeAllow === undefined) {
		prepared.hasUnsafeAllow = hasUnsafeAllowSyntax(prepared.raw);
	}
	return prepared.hasUnsafeAllow;
}

function getRawSplit(prepared: PreparedShellCommand): ShellSplit {
	if (!prepared.rawSplit) prepared.rawSplit = splitShell(prepared.raw);
	return prepared.rawSplit;
}

function getTrimmedSplit(prepared: PreparedShellCommand): ShellSplit {
	if (!prepared.trimmedSplit) {
		prepared.trimmedSplit =
			prepared.trimmed === prepared.raw ? getRawSplit(prepared) : splitShell(prepared.trimmed);
	}
	return prepared.trimmedSplit;
}

export function preparedCommandMatchesRule(
	ruleContent: string,
	prepared: PreparedShellCommand,
	behavior: "allow" | "deny" | "ask",
): boolean {
	const { compiled } = getCompiledRuleEntry(ruleContent);

	if (behavior === "allow") {
		if (prepared.hasNull === undefined) prepared.hasNull = prepared.raw.includes("\0");
		if (prepared.hasNull) return false;
		if (compiled.type === "exact" && compiled.command === prepared.trimmed) return true;
		if (getHasUnsafeAllow(prepared)) return false;
		const { parts, hasSeparator } = getTrimmedSplit(prepared);
		return !hasSeparator && parts.length === 1 && subcommandMatchesAllowRule(compiled, parts[0]!);
	}

	const grabby = getPreparedGrabby(prepared);
	if (grabby.alwaysMatches) return true;
	const variants = grabby.variants;
	for (let i = 0; i < variants.length; i++) {
		if (candidateMatchesRule(compiled, variants[i]!)) return true;
	}
	return false;
}

export function preparedCommandAllowedByRuleUnion(
	allowRuleContents: readonly string[],
	prepared: PreparedShellCommand,
	isSubcommandPreapproved?: (sub: string) => boolean,
	cwd: string = process.cwd(),
): boolean {
	if (getHasUnsafeAllow(prepared)) return false;
	const { parts, hasPipeOrBackground } = getRawSplit(prepared);
	if (hasPipeOrBackground) return false;

	const subs = filterCdCwdSubcommands(parts, cwd);
	if (subs.length === 0 || subs.length > MAX_SUBCOMMANDS_FOR_SECURITY_CHECK) return false;
	if (subs.some(isCompoundCommand)) return false;

	const cdCount = subs.filter((s) => isNormalizedCdCommand(s)).length;
	if (cdCount > 1) return false;
	if (cdCount > 0 && subs.some((s) => isNormalizedGitCommand(s))) return false;

	const rules = allowRuleContents.map((c) => getCompiledRuleEntry(c).compiled);
	return subs.every(
		(sub) =>
			rules.some((rule) => subcommandMatchesAllowRule(rule, sub)) ||
			(isSubcommandPreapproved?.(sub) ?? false),
	);
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Whether a Bash command matches a content rule string for the given behavior.
 *
 * Deny/ask: grabby, match on full command OR any subcommand (can't be
 * bypassed by wrapping a denied command in a compound expression).
 *
 * Allow: conservative, only a single non-compound subcommand matches.
 */
export function commandMatchesRuleForBehavior(
	ruleContent: string,
	command: string,
	behavior: "allow" | "deny" | "ask",
): boolean {
	return preparedCommandMatchesRule(ruleContent, prepareShellCommand(command), behavior);
}

/** Max subcommands before the allow-union refuses to auto-approve (CC-643). */
export const MAX_SUBCOMMANDS_FOR_SECURITY_CHECK = 50;

/** Filter no-op `cd <cwd>` prefixes models like to prepend. */
export function filterCdCwdSubcommands(
	subs: string[],
	cwd: string,
): string[] {
	return subs.filter((s) => s !== `cd ${cwd}`);
}

/** Whether a subcommand is a cd/pushd/popd after stripping safe wrappers. */
export function isNormalizedCdCommand(command: string): boolean {
	const s = stripSafeWrappers(command);
	return /^(?:cd|pushd|popd)(?:\s|$)/.test(s);
}

/** Whether a subcommand is a git command after stripping safe wrappers. */
export function isNormalizedGitCommand(command: string): boolean {
	if (command.startsWith("git ") || command === "git") return true;
	const s = stripSafeWrappers(command);
	return /^(?:git(?:\s|$)|xargs .* git(?:\s|$))/.test(s);
}

/**
 * Allow-rule UNION: a compound command auto-approves iff EVERY subcommand is
 * covered by SOME allow rule OR is independently pre-approved (e.g. read-only).
 *
 * Structural guards (reference verbatim):
 * - Reject syntax outside the supported command-list subset before any preapproval.
 * - Cap at MAX_SUBCOMMANDS_FOR_SECURITY_CHECK.
 * - Multiple cd subcommands → ask.
 * - cd + git together → ask (bare-repo code-execution risk).
 */
export function commandAllowedByRuleUnion(
	allowRuleContents: readonly string[],
	command: string,
	isSubcommandPreapproved?: (sub: string) => boolean,
	cwd: string = process.cwd(),
): boolean {
	if (hasUnsafeAllowSyntax(command)) return false;
	const { parts, hasPipeOrBackground } = splitShell(command);
	if (hasPipeOrBackground) return false;

	const subs = filterCdCwdSubcommands(parts, cwd);
	if (subs.length === 0 || subs.length > MAX_SUBCOMMANDS_FOR_SECURITY_CHECK) return false;
	if (subs.some(isCompoundCommand)) return false;

	const cdCount = subs.filter((s) => isNormalizedCdCommand(s)).length;
	if (cdCount > 1) return false;
	if (cdCount > 0 && subs.some((s) => isNormalizedGitCommand(s))) return false;

	const rules = allowRuleContents.map((c) => getCompiledRuleEntry(c).compiled);
	return subs.every(
		(sub) =>
			rules.some((rule) => subcommandMatchesAllowRule(rule, sub)) ||
			(isSubcommandPreapproved?.(sub) ?? false),
	);
}

// ── Glob matching (no `ignore` package available) ─────────────────────────────

export interface PreparedGlobPath {
	readonly absPath: string;
	readonly segments: readonly string[];
	readonly resolvedBase: string;
}

export function prepareGlobPath(path: string, base?: string): PreparedGlobPath {
	const resolvedBase = toSlash(base ?? process.cwd());
	const slashPath = toSlash(path);
	const absPath = posix.normalize(
		isAbsSlash(slashPath) ? slashPath : posix.join(resolvedBase, slashPath),
	);
	return {
		absPath,
		segments: absPath.split("/"),
		resolvedBase,
	};
}

export function globMatchPrepared(pattern: string, prepared: PreparedGlobPath): boolean {
	let resolvedPattern: string;
	if (pattern.startsWith("//")) {
		resolvedPattern = pattern.slice(1);
	} else if (pattern.startsWith("~/")) {
		resolvedPattern = posix.join(homedir(), pattern.slice(2));
	} else if (isAbsSlash(pattern)) {
		resolvedPattern = pattern;
	} else {
		resolvedPattern = posix.join(prepared.resolvedBase, pattern);
	}
	const compiled = getCompiledGlob(resolvedPattern);
	if (!compiled) return false;
	return matchCompiledGlob(compiled, prepared.segments);
}

/**
 * Simple glob matcher using gitignore-like semantics.
 * Supports * (any chars except /), ** (any path segment), ? (one char), [abc].
 * Used by the path-rule engine for file-path permission globs.
 *
 * @param pattern - Relative or absolute glob pattern.
 * @param path - Absolute file path to test.
 * @param base - Root against which relative paths are resolved (cwd by default).
 */
export function globMatch(pattern: string, path: string, base?: string): boolean {
	return globMatchPrepared(pattern, prepareGlobPath(path, base));
}

const GLOBSTAR = Symbol("globstar");
const STAR = Symbol("star");
const ANY_CHAR = Symbol("any char");

interface GlobClass {
	negative: boolean;
	ranges: [number, number][];
}

type GlobToken = string | typeof STAR | typeof ANY_CHAR | GlobClass;
type LiteralGlobSegment = { kind: "literal"; text: string };
type GlobSegment = readonly GlobToken[] | LiteralGlobSegment | typeof GLOBSTAR;

interface CompiledGlob {
	segments: readonly GlobSegment[];
	hasGlobstar: boolean;
	trailingGlobstarOnly: boolean;
}

const compiledGlobCache = new Map<string, CompiledGlob | null>();

function parseGlobClass(segment: string, start: number): { token: GlobClass; end: number } | undefined {
	const negative = segment[start] === "!" || segment[start] === "^";
	const values: { code: number; dash: boolean }[] = [];
	let i = start + Number(negative);
	for (; i < segment.length && segment[i] !== "]"; i++) {
		const escaped = segment[i] === "\\";
		if (escaped) i++;
		if (i === segment.length) return undefined;
		values.push({ code: segment.charCodeAt(i), dash: !escaped && segment[i] === "-" });
	}
	if (i === segment.length || values.length === 0) return undefined;

	const ranges: [number, number][] = [];
	for (let j = 0; j < values.length; j++) {
		const first = values[j]!.code;
		if (values[j + 1]?.dash && j + 2 < values.length) {
			const last = values[j + 2]!.code;
			if (last < first) return undefined;
			ranges.push([first, last]);
			j += 2;
		} else {
			ranges.push([first, first]);
		}
	}
	return { token: { negative, ranges }, end: i };
}

function parseGlobSegment(segment: string): GlobSegment | undefined {
	const tokens: GlobToken[] = [];
	let allLiteral = true;
	for (let i = 0; i < segment.length; i++) {
		const char = segment[i]!;
		if (char === "\\") {
			if (++i === segment.length) return undefined;
			tokens.push(segment[i]!);
		} else if (char === "*") {
			allLiteral = false;
			if (tokens.at(-1) !== STAR) tokens.push(STAR);
		} else if (char === "?") {
			allLiteral = false;
			tokens.push(ANY_CHAR);
		} else if (char === "[") {
			allLiteral = false;
			const parsed = parseGlobClass(segment, i + 1);
			if (!parsed) return undefined;
			tokens.push(parsed.token);
			i = parsed.end;
		} else {
			tokens.push(char);
		}
	}
	if (allLiteral) return { kind: "literal", text: tokens.join("") };
	return tokens;
}

function getCompiledGlob(pattern: string): CompiledGlob | null {
	const cached = compiledGlobCache.get(pattern);
	if (cached !== undefined) return cached;

	const segments: GlobSegment[] = [];
	let globstarCount = 0;
	for (const segment of pattern.split("/")) {
		if (segment === "**") {
			if (segments.at(-1) !== GLOBSTAR) {
				segments.push(GLOBSTAR);
				globstarCount++;
			}
		} else {
			const parsed = parseGlobSegment(segment);
			if (!parsed) {
				setBoundedCache(compiledGlobCache, pattern, null);
				return null;
			}
			segments.push(parsed);
		}
	}
	const compiled: CompiledGlob = {
		segments,
		hasGlobstar: globstarCount > 0,
		trailingGlobstarOnly: globstarCount === 1 && segments.at(-1) === GLOBSTAR,
	};
	setBoundedCache(compiledGlobCache, pattern, compiled);
	return compiled;
}

function matchSegmentEntry(segment: Exclude<GlobSegment, typeof GLOBSTAR>, name: string): boolean {
	if (!Array.isArray(segment)) return (segment as LiteralGlobSegment).text === name;
	return matchGlobSegment(segment, name);
}

let segScratchA = new Uint8Array(64);
let segScratchB = new Uint8Array(64);
let tokScratchA = new Uint8Array(128);
let tokScratchB = new Uint8Array(128);

function matchCompiledGlob(compiled: CompiledGlob, path: readonly string[]): boolean {
	const pattern = compiled.segments;
	const trailingEmpty = path.at(-1) === "";
	if (!compiled.hasGlobstar) {
		if (pattern.length !== path.length && !(trailingEmpty && pattern.length === path.length - 1)) return false;
		for (let i = 0; i < pattern.length; i++) {
			const segment = pattern[i]!;
			if (segment === GLOBSTAR || !matchSegmentEntry(segment, path[i]!)) return false;
		}
		return true;
	}

	if (compiled.trailingGlobstarOnly) {
		const prefixLen = pattern.length - 1;
		if (path.length < prefixLen) return false;
		for (let i = 0; i < prefixLen; i++) {
			const segment = pattern[i]!;
			if (segment === GLOBSTAR || !matchSegmentEntry(segment, path[i]!)) return false;
		}
		return true;
	}

	const needed = path.length + 1;
	if (segScratchA.length < needed) {
		segScratchA = new Uint8Array(needed * 2);
		segScratchB = new Uint8Array(needed * 2);
	}
	let previous = segScratchA;
	let current = segScratchB;
	previous[0] = 1;
	for (let i = 1; i <= path.length; i++) previous[i] = 0;

	for (let s = 0; s < pattern.length; s++) {
		const segment = pattern[s]!;
		if (segment === GLOBSTAR) {
			current[0] = previous[0]!;
			for (let i = 1; i <= path.length; i++) {
				current[i] = previous[i]! | current[i - 1]!;
			}
		} else {
			current[0] = 0;
			for (let i = 1; i <= path.length; i++) {
				current[i] = previous[i - 1] === 1 && matchSegmentEntry(segment, path[i - 1]!) ? 1 : 0;
			}
		}
		[previous, current] = [current, previous];
	}
	return previous[path.length] === 1 || (trailingEmpty && previous[path.length - 1] === 1);
}

function matchGlobChar(token: Exclude<GlobToken, typeof STAR>, char: string): boolean {
	if (token === ANY_CHAR) return true;
	if (typeof token === "string") return token === char;
	const code = char.charCodeAt(0);
	return token.ranges.some(([first, last]) => code >= first && code <= last) !== token.negative;
}

function matchGlobSegment(tokens: readonly GlobToken[], name: string): boolean {
	if (!tokens.includes(STAR)) {
		if (tokens.length !== name.length) return false;
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			if (token === STAR || !matchGlobChar(token, name[i]!)) return false;
		}
		return true;
	}

	const needed = name.length + 1;
	if (tokScratchA.length < needed) {
		tokScratchA = new Uint8Array(needed * 2);
		tokScratchB = new Uint8Array(needed * 2);
	}
	let previous = tokScratchA;
	let current = tokScratchB;
	previous[0] = 1;
	for (let i = 1; i <= name.length; i++) previous[i] = 0;

	for (let t = 0; t < tokens.length; t++) {
		const token = tokens[t]!;
		if (token === STAR) {
			current[0] = previous[0]!;
			for (let i = 1; i <= name.length; i++) {
				current[i] = previous[i]! | current[i - 1]!;
			}
		} else {
			current[0] = 0;
			for (let i = 1; i <= name.length; i++) {
				current[i] = previous[i - 1] === 1 && matchGlobChar(token, name[i - 1]!) ? 1 : 0;
			}
		}
		[previous, current] = [current, previous];
	}
	return previous[name.length] === 1;
}
