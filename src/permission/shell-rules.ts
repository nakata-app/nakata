// Svelka shell-command permission-rule matching.
// Deny and ask consider split and embedded commands. Allow rules use a
// conservative subset of shell syntax and preserve explicit literal approvals.

import { homedir } from "node:os";
import { posix } from "node:path";
import { toSlash, isAbsSlash } from "./auto-mode.ts";

// ── Rule types ───────────────────────────────────────────────────────────────

export type ShellRuleKind =
	| { type: "exact"; command: string }
	| { type: "prefix"; prefix: string }
	| { type: "wildcard"; pattern: string };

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

/** Quote-preserving offsets for outer substitutions. Each nested body is scanned
 * later within the extraction budget. A stack keeps balancing iterative. */
function substitutionSpans(command: string): Map<number, EmbeddedSpan> {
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

function splitShell(command: string, spans = substitutionSpans(command)): ShellSplit {
	const parts: string[] = [];
	let hasSeparator = false;
	let hasPipeOrBackground = false;
	if (command.includes("<<")) {
		const part = command.trim();
		return { parts: part ? [part] : [], hasSeparator, hasPipeOrBackground };
	}

	let current = "";
	let quote: Quote;
	let wordStart = true;
	let i = 0;
	const flush = () => {
		const part = current.trim();
		if (part) parts.push(part);
		current = "";
	};

	while (i < command.length) {
		const char = command[i]!;
		const next = command[i + 1];
		const span = spans.get(i);
		if (span) {
			current += command.slice(i, span.end);
			wordStart = false;
			i = span.end;
			continue;
		}
		if (char === "\\" && quote !== "'" && next !== undefined) {
			if (!quote && next === "\n") {
				i += 2;
				continue;
			}
			current += char + next;
			i += 2;
			wordStart = false;
			continue;
		}
		if (!quote && char === "$" && next === "'") {
			quote = "ansi";
			current += "$'";
			i += 2;
			wordStart = false;
			continue;
		}
		if (quote || char === "'" || char === '"') {
			quote = nextQuote(quote, char);
			current += char;
			i++;
			wordStart = false;
			continue;
		}

		const fd = wordStart && (char === "1" || char === "2") && next === ">";
		const both = char === "&" && next === ">";
		if (char === ">" || fd || both) {
			let target = i + (fd || both ? 2 : 1);
			const modifier = command[target];
			if (modifier === ">" || (!both && (modifier === "&" || modifier === "|"))) target++;
			while (isHorizontalSpace(command[target])) target++;
			i = shellWordEnd(command, target, spans, true);
			wordStart = true;
			continue;
		}

		if (char === ";" || char === "|" || char === "&" || isLineBreak(char)) {
			const and = char === "&" && next === "&";
			hasSeparator = true;
			hasPipeOrBackground ||= char === "|" || (char === "&" && !and);
			flush();
			i += and || (char === "|" && next === "|") ? 2 : 1;
			wordStart = true;
			continue;
		}

		current += char;
		wordStart = isHorizontalSpace(char);
		i++;
	}
	flush();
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

function matchesGrabbyVariants(command: string, matches: (candidate: string) => boolean): boolean {
	const candidates = new Set([command]);
	for (const candidate of candidates) {
		if (matches(candidate)) return true;
		const basename = basenameLeadingCommand(candidate);
		if (basename !== candidate && matches(basename)) return true;
		candidates.add(stripAllLeadingEnvVars(candidate));
		candidates.add(stripSafeWrappers(candidate));
		// The rule must hold conservatively if normalization exhausts its budget.
		if (candidates.size > MAX_WRAPPER_CANDIDATES) return true;
	}
	return false;
}

// ── Rule parsing ──────────────────────────────────────────────────────────────

/** "npm:*" → prefix "npm"; "git *" → wildcard; otherwise exact. */
export function parseShellRule(content: string): ShellRuleKind {
	const prefixMatch = content.match(/^(.+):\*$/);
	if (prefixMatch?.[1]) return { type: "prefix", prefix: prefixMatch[1] };
	if (hasWildcards(content)) return { type: "wildcard", pattern: content };
	return { type: "exact", command: content };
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

/** Find a literal fragment using KMP, consuming command text only once. */
function findFragment(fragment: string, command: string, start: number, end: number): number {
	const failure = new Uint32Array(fragment.length);
	for (let i = 1, matched = 0; i < fragment.length; i++) {
		while (matched > 0 && fragment[i] !== fragment[matched]) matched = failure[matched - 1]!;
		if (fragment[i] === fragment[matched]) matched++;
		failure[i] = matched;
	}
	for (let i = start, matched = 0; i < end; i++) {
		while (matched > 0 && command[i] !== fragment[matched]) matched = failure[matched - 1]!;
		if (command[i] === fragment[matched]) matched++;
		if (matched === fragment.length) return i + 1;
	}
	return -1;
}

/** Match literal fragments separated by stars, including escaped stars and slashes. */
export function matchWildcardPattern(pattern: string, command: string): boolean {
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

	if (stars === 0) return command === literal;
	const prefix = fragments[0]!;
	if (stars === 1 && !literal && prefix.endsWith(" ") && command === prefix.slice(0, -1)) return true;
	const end = command.length - literal.length;
	if (prefix.length > end || !command.startsWith(prefix) || !command.endsWith(literal)) return false;

	let cursor = prefix.length;
	for (let i = 1; i < fragments.length; i++) {
		cursor = findFragment(fragments[i]!, command, cursor, end);
		if (cursor === -1) return false;
	}
	return true;
}

/**
 * Whether ONE candidate matches a prefix rule.
 * Word-boundary check: "ls" never matches "lsof".
 * Also matches "xargs <prefix> ..." form.
 */
function prefixMatchesCandidate(prefix: string, cmd: string): boolean {
	if (cmd === prefix) return true;
	if (cmd.startsWith(`${prefix} `)) return true;
	const xargsPrefix = `xargs ${prefix}`;
	if (cmd === xargsPrefix) return true;
	if (cmd.startsWith(`${xargsPrefix} `)) return true;
	return false;
}

/** Whether ONE candidate matches the rule (any type). */
function candidateMatchesRule(rule: ShellRuleKind, candidate: string): boolean {
	switch (rule.type) {
		case "exact": return rule.command === candidate;
		case "prefix": return prefixMatchesCandidate(rule.prefix, candidate);
		case "wildcard": return matchWildcardPattern(rule.pattern, candidate);
	}
}

/**
 * Allow-shaped match of a single split subcommand.
 * Strips safe wrappers and re-checks for compound operators (reference guard).
 */
function subcommandMatchesAllowRule(rule: ShellRuleKind, sub: string): boolean {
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

function basenameLeadingCommand(cmd: string): string {
	const match = /^(\S+)([\s\S]*)$/.exec(cmd);
	if (!match) return cmd;
	const word = match[1]!;
	return word.slice(word.lastIndexOf("/") + 1) + match[2]!;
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
	let quote: Quote;
	let text = "";
	const ansi = /\$'((?:\\[\s\S]|[^'\\])*)'/y;
	for (let i = 0; i < word.length; i++) {
		const char = word[i]!;
		const next = word[i + 1];
		if (!quote && char === "$" && next === "'") {
			ansi.lastIndex = i;
			const quoted = ansi.exec(word);
			if (quoted) {
				text += decodeAnsiQuote(quoted[1]!);
				i = ansi.lastIndex - 1;
				continue;
			}
		}
		if (char === "\\" && next !== undefined && (!quote || (quote === '"' && '$"`\\\n'.includes(next)))) {
			if (next !== "\n") text += next;
			i++;
		} else {
			const after = nextQuote(quote, char);
			if (after === quote) text += char;
			quote = after;
		}
	}
	return text;
}

interface ShellWord {
	start: number;
	end: number;
	value: string;
}

function* shellWords(text: string): Generator<ShellWord, void> {
	const spans = substitutionSpans(text);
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
	commands: string[];
	limited: boolean;
}

function extractEmbeddedCommands(command: string): EmbeddedCommands {
	const commands: string[] = [];
	const seen = new Set([command]);
	const queue = [{ text: command, depth: 0 }];
	let limited = false;
	for (const { text, depth } of queue) {
		const add = (candidate: string | undefined) => {
			const trimmed = candidate?.trim();
			if (!trimmed || seen.has(trimmed)) return;
			if (depth >= MAX_EMBEDDED_DEPTH || commands.length >= MAX_EMBEDDED_COMMANDS) {
				limited = true;
				return;
			}
			commands.push(trimmed);
			seen.add(trimmed);
			queue.push({ text: trimmed, depth: depth + 1 });
		};

		const spans = substitutionSpans(text);
		for (const { bodyStart, end } of spans.values()) {
			add(text.slice(bodyStart, end - 1));
			if (limited) return { commands, limited };
		}

		const heredoc = /<<(-?)[ \t]*(['"]?)(\w+)\2[ \t]*(?:\r\n|\r|\n)/.exec(text);
		if (heredoc) {
			const body = text.slice(heredoc.index + heredoc[0].length);
			for (const line of body.split(/\r\n|\r|\n/)) {
				if ((heredoc[1] ? line.replace(/^\t+/, "") : line) === heredoc[3]) break;
				add(line);
				if (limited) return { commands, limited };
			}
		}

		for (const sub of splitShell(text, spans).parts) {
			const source = stripSafeWrappers(stripAllLeadingEnvVars(sub));
			const words = shellWords(source);
			const leading = words.next().value;
			if (!leading) continue;
			const wrapper = leading.value.slice(leading.value.lastIndexOf("/") + 1);
			if (SHELL_INTERPRETERS.has(wrapper)) add(interpreterCommand(words));
			else if (RUNS_REST.has(wrapper)) add(stripWrapperToCommand(source, wrapper, words));
			if (limited) return { commands, limited };
		}
	}
	return { commands, limited };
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
	const cmd = command.trim();
	const rule = parseShellRule(ruleContent);

	if (behavior === "allow") {
		if (command.includes("\0")) return false;
		if (rule.type === "exact" && rule.command === cmd) return true;
		if (hasUnsafeAllowSyntax(command)) return false;
		const { parts, hasSeparator } = splitShell(cmd);
		return !hasSeparator && parts.length === 1 && subcommandMatchesAllowRule(rule, parts[0]!);
	}

	const matches = (candidate: string) => candidateMatchesRule(rule, candidate);
	const checked = new Set<string>();
	const consider = (source: string): boolean => {
		const candidate = source.trim();
		if (!candidate || checked.has(candidate)) return false;
		checked.add(candidate);
		if (matchesGrabbyVariants(candidate, matches)) return true;
		const deobfuscated = deobfuscateShellWord(candidate);
		return deobfuscated !== candidate && matchesGrabbyVariants(deobfuscated, matches);
	};

	if (consider(cmd) || splitCommand(cmd).some(consider)) return true;
	const embedded = extractEmbeddedCommands(cmd);
	return embedded.limited || embedded.commands.some((source) => consider(source) || splitCommand(source).some(consider));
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

	const rules = allowRuleContents.map(parseShellRule);
	return subs.every(
		(sub) =>
			rules.some((rule) => subcommandMatchesAllowRule(rule, sub)) ||
			(isSubcommandPreapproved?.(sub) ?? false),
	);
}

// ── Glob matching (no `ignore` package available) ─────────────────────────────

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
	// Resolve both to absolute posix paths for comparison. The `path` argument is
	// a concrete FILE PATH (not a glob), so slash-normalizing it is safe — it has
	// no glob-escape semantics — and it lets a Windows path (backslashes, or a
	// 'C:/' drive-absolute the bare posix.isAbsolute would miss) match a
	// posix-written deny/allow rule instead of being re-joined under base and
	// evading it. The `pattern` is deliberately NOT touched: globMatchRaw treats
	// '\\' as a glob escape there.
	const resolvedBase = toSlash(base ?? process.cwd());
	const slashPath = toSlash(path);
	const absPath = posix.normalize(
		isAbsSlash(slashPath) ? slashPath : posix.join(resolvedBase, slashPath),
	);

	let resolvedPattern: string;
	if (pattern.startsWith("//")) {
		// // → filesystem root
		resolvedPattern = pattern.slice(1);
	} else if (pattern.startsWith("~/")) {
		resolvedPattern = posix.join(homedir(), pattern.slice(2));
	} else if (isAbsSlash(pattern)) {
		// isAbsSlash (not bare posix.isAbsolute) so a drive-absolute rule like
		// 'C:/prod/**' is recognized as absolute rather than re-joined under base.
		// Only absolute-DETECTION changes; the pattern text is left intact so its
		// glob-escape semantics are preserved.
		resolvedPattern = pattern;
	} else {
		resolvedPattern = posix.join(resolvedBase, pattern);
	}

	// A trailing "/**" must match the directory itself AND everything beneath it.
	// The "**" segment in globMatchRaw already matches zero-or-more segments, so
	// pass the pattern through unchanged. (Previously this stripped "/**" down to
	// the bare directory, which matched the dir but NOT its children, silently
	// voiding a path-scoped rule like deny Edit(//prod/**).)
	return globMatchRaw(resolvedPattern, absPath);
}

const GLOBSTAR = Symbol("globstar");
const STAR = Symbol("star");
const ANY_CHAR = Symbol("any char");

interface GlobClass {
	negative: boolean;
	ranges: [number, number][];
}

type GlobToken = string | typeof STAR | typeof ANY_CHAR | GlobClass;
type GlobSegment = readonly GlobToken[] | typeof GLOBSTAR;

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

function parseGlobSegment(segment: string): GlobToken[] | undefined {
	const tokens: GlobToken[] = [];
	for (let i = 0; i < segment.length; i++) {
		const char = segment[i]!;
		if (char === "\\") {
			if (++i === segment.length) return undefined;
			tokens.push(segment[i]!);
		} else if (char === "*") {
			if (tokens.at(-1) !== STAR) tokens.push(STAR);
		} else if (char === "?") {
			tokens.push(ANY_CHAR);
		} else if (char === "[") {
			const parsed = parseGlobClass(segment, i + 1);
			if (!parsed) return undefined;
			tokens.push(parsed.token);
			i = parsed.end;
		} else {
			tokens.push(char);
		}
	}
	return tokens;
}

function globMatchRaw(pattern: string, path: string): boolean {
	const segments: GlobSegment[] = [];
	for (const segment of pattern.split("/")) {
		if (segment === "**") {
			if (segments.at(-1) !== GLOBSTAR) segments.push(GLOBSTAR);
		} else {
			const tokens = parseGlobSegment(segment);
			if (!tokens) return false;
			segments.push(tokens);
		}
	}
	return matchSegments(segments, path.split("/"));
}

function matchSegments(pattern: GlobSegment[], path: string[]): boolean {
	const trailingEmpty = path.at(-1) === "";
	if (!pattern.includes(GLOBSTAR)) {
		if (pattern.length !== path.length && !(trailingEmpty && pattern.length === path.length - 1)) return false;
		return pattern.every((segment, i) => segment !== GLOBSTAR && matchGlobSegment(segment, path[i]!));
	}

	// One row per pattern segment. Each (pattern index, path index) is
	// visited once, and only the previous row is needed.
	let previous = new Uint8Array(path.length + 1);
	let current = new Uint8Array(path.length + 1);
	previous[0] = 1;
	for (const segment of pattern) {
		current[0] = segment === GLOBSTAR ? previous[0]! : 0;
		for (let i = 1; i <= path.length; i++) {
			current[i] = segment === GLOBSTAR
				? previous[i]! | current[i - 1]!
				: Number(previous[i - 1] === 1 && matchGlobSegment(segment, path[i - 1]!));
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
		return tokens.length === name.length &&
			tokens.every((token, i) => token !== STAR && matchGlobChar(token, name[i]!));
	}

	let previous = new Uint8Array(name.length + 1);
	let current = new Uint8Array(name.length + 1);
	previous[0] = 1;
	for (const token of tokens) {
		current[0] = token === STAR ? previous[0]! : 0;
		for (let i = 1; i <= name.length; i++) {
			current[i] = token === STAR
				? previous[i]! | current[i - 1]!
				: Number(previous[i - 1] === 1 && matchGlobChar(token, name[i - 1]!));
		}
		[previous, current] = [current, previous];
	}
	return previous[name.length] === 1;
}
