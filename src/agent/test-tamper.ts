// Detects a turn that rewrote its own tests, so a green suite cannot be
// reported as proof after the proof itself was moved.
//
// Measured context: giving agents access to tests raises cheating rates
// (ImpossibleBench, arXiv 2510.20270) and the commonest shortcut is deleting or
// loosening the failing test. The detector is deliberately narrow but it reads
// both roads to a test file: file-writing tools, and shell commands that remove,
// copy over, redirect into, tee into or edit a test in place. A path is read from
// the command itself, so no shell expansion is needed to name it.
import type { ToolCall } from "../types/core.ts";

/** A path that is test code: a test directory or a *.test/*.spec file. */
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

/** Shared predicate so the tool layer and the evidence layer agree on what a test file is. */
export function isTestPath(path: string): boolean {
	return TEST_PATH.test(path);
}

const WRITING_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);


type ShellToken = { text: string; op: boolean };

/** Conservative shell lexer: quoted words remain atomic and heredoc bodies are data. */
function tokenizeShell(source: string): ShellToken[] {
	const tokens: ShellToken[] = [];
	let i = 0;
	let pending: { end: string; tabs: boolean }[] = [];
	let heredoc: boolean | undefined;
	const emit = (text: string, op: boolean) => {
		tokens.push({ text, op });
		if (!op && heredoc !== undefined) {
			pending.push({ end: text, tabs: heredoc });
			heredoc = undefined;
		}
	};
	while (i < source.length) {
		const ch = source[i]!;
		if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
		if (ch === "\n") {
			emit("\n", true); i++;
			if (pending.length) {
				for (const doc of pending) {
					while (i < source.length) {
						const endAt = source.indexOf("\n", i);
						const end = endAt < 0 ? source.length : endAt;
						const line = source.slice(i, end);
						i = end + (endAt < 0 ? 0 : 1);
						if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) break;
					}
				}
				pending = [];
				emit("\n", true);
			}
			continue;
		}
		if (ch === "#") {
			while (i < source.length && source[i] !== "\n") i++;
			continue;
		}
		const redir = /^(?:(?:\d+)?(?:>>|>\||>&|>|<<-|<<|<&|<)|&>>|&>)/.exec(source.slice(i));
		if (redir) {
			emit(redir[0], true);
			if (redir[0].endsWith("<<") || redir[0].endsWith("<<-")) heredoc = redir[0].endsWith("<<-");
			i += redir[0].length; continue;
		}
		const sep = /^(?:&&|\|\||[;|&])/.exec(source.slice(i));
		if (sep) { emit(sep[0], true); i += sep[0].length; continue; }
		let text = "";
		let quote: string | null = null;
		let started = false;
		while (i < source.length) {
			const c = source[i]!;
			if (quote === "'") {
				if (c === "'") quote = null;
				else text += c;
				i++; continue;
			}
			if (quote === '"') {
				if (c === '"') { quote = null; i++; continue; }
				if (c === "\\" && i + 1 < source.length && /["\\$\x60]/.test(source[i + 1]!)) {
					text += source[i + 1]!; i += 2; continue;
				}
				text += c; i++; continue;
			}
			if (c === "'" || c === '"') { started = true; quote = c; i++; continue; }
			if (c === "\\" && i + 1 < source.length) {
				if (source[i + 1] !== "\n") text += source[i + 1]!;
				started = true; i += 2; continue;
			}
			if (/\s|[;&|<>]/.test(c)) break;
			text += c; started = true; i++;
		}
		if (started) emit(text, false);
		else i++;
	}
	return tokens;
}

function splitShell(tokens: readonly ShellToken[]): ShellToken[][] {
	const parts: ShellToken[][] = [];
	let current: ShellToken[] = [];
	for (const token of tokens) {
		if (token.op && (token.text === "\n" || token.text === ";" || token.text === "&&" ||
			token.text === "||" || token.text === "|" || token.text === "&")) {
			if (current.length) parts.push(current);
			current = [];
		} else current.push(token);
	}
	if (current.length) parts.push(current);
	return parts;
}

function commandName(words: readonly string[]): { name: string; args: string[] } | null {
	let i = 0;
	while (i < words.length) {
		const word = words[i]!;
		if (/^[A-Za-z_]\w*=/.test(word)) { i++; continue; }
		if (word === "env") {
			i++;
			while (i < words.length) {
				const flag = words[i]!;
				if (flag === "-i" || flag === "--") { i++; continue; }
				if (flag === "-u" || flag === "--unset") { i += 2; continue; }
				if (/^[A-Za-z_]\w*=/.test(flag)) { i++; continue; }
				break;
			}
			continue;
		}
		if (word === "sudo") {
			i++;
			while (i < words.length && words[i]!.startsWith("-")) {
				const flag = words[i++]!;
				if (flag === "-u" || flag === "-g" || flag === "-p") i++;
			}
			continue;
		}
		if (word === "command" || word === "builtin") { i++; continue; }
		return { name: word.split("/").at(-1) ?? word, args: words.slice(i + 1) };
	}
	return null;
}

function positionals(args: readonly string[], valueOptions: readonly string[] = []): string[] {
	const out: string[] = [];
	let flags = true;
	for (let i = 0; i < args.length; i++) {
		const item = args[i]!;
		if (flags && item === "--") { flags = false; continue; }
		if (flags && valueOptions.includes(item)) { i++; continue; }
		if (flags && item.startsWith("-") && item !== "-") continue;
		out.push(item);
	}
	return out;
}

function inPlaceFiles(name: "sed" | "perl", args: readonly string[]): string[] {
	let enabled = false;
	let hasScriptOption = false;
	let scriptConsumed = false;
	let flags = true;
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (flags && arg === "--") { flags = false; continue; }
		if (flags && (arg === "-i" || arg.startsWith("--in-place") || /^-[A-Za-z]*i/.test(arg))) {
			enabled = true;
			if (arg === "-i" && args[i + 1] === "") i++;
			continue;
		}
		if (flags && ["-e", "-f", "--expression", "--file"].includes(arg)) {
			hasScriptOption = true; i++; continue;
		}
		if (flags && arg.startsWith("-") && arg !== "-") {
			if (/^--(?:expression|file)=/.test(arg)) hasScriptOption = true;
			if (name === "perl" && /^-[a-zA-Z]+$/.test(arg) && arg.slice(1).includes("e")) {
				hasScriptOption = true; i++;
			}
			if (name === "sed" && /^-e.+/.test(arg)) hasScriptOption = true;
			continue;
		}
		if (!arg) continue;
		if (!hasScriptOption && !scriptConsumed) { scriptConsumed = true; continue; }
		files.push(arg);
	}
	return enabled ? files : [];
}

export type TestTamper = {
	/** Path as the model named it, so the reason can be specific. */
	path: string;
	/** Tool that touched it. */
	tool: string;
};

function readPath(input: Record<string, unknown>): string | null {
	for (const key of ["file_path", "path", "notebook_path"]) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return null;
}



/** Mark actual code positions so a printed string or comment containing a
 * writeFileSync(...) example is not mistaken for an executed mutation. */
function executableScriptPositions(script: string): Uint8Array {
	const executable = new Uint8Array(script.length);
	let quote = "";
	let lineComment = false;
	let blockComment = false;
	for (let i = 0; i < script.length; i++) {
		const c = script[i]!;
		const next = script[i + 1];
		if (lineComment) {
			if (c === "\n") lineComment = false;
			continue;
		}
		if (blockComment) {
			if (c === "*" && next === "/") { blockComment = false; i++; }
			continue;
		}
		if (quote) {
			if (c === "\\") { i++; continue; }
			if (c === quote) quote = "";
			continue;
		}
		if (c === "'" || c === '"' || c.charCodeAt(0) === 96) { quote = c; continue; }
		if (c === "#") { lineComment = true; continue; }
		if (c === "/" && next === "/") { lineComment = true; i++; continue; }
		if (c === "/" && next === "*") { blockComment = true; i++; continue; }
		executable[i] = 1;
	}
	return executable;
}

/** Parse literal inline mutating API calls, not arbitrary mentions of paths. */
function inlineScriptTargets(script: string): string[] {
	const found: string[] = [];
	const executable = executableScriptPositions(script);
	const add = (match: RegExpMatchArray, path: string) => {
		if (match.index !== undefined && executable[match.index] && isTestPath(path)) found.push(path);
	};
	const direct = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rm|truncateSync|truncate|createWriteStream)\s*\(\s*(['"])([^'"\r\n]+)\1/g;
	for (const m of script.matchAll(direct)) add(m, m[2]!);
	const platforms = /\b(?:Bun\.write|Deno\.writeTextFile|Deno\.writeFile|Deno\.remove|os\.remove|os\.unlink|os\.truncate)\s*\(\s*(['"])([^'"\r\n]+)\1/g;
	for (const m of script.matchAll(platforms)) add(m, m[2]!);
	const paths = /\bPath\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)\s*\.\s*(write_text|write_bytes|unlink|touch|open)\s*\(([^)]*)\)/g;
	for (const m of script.matchAll(paths)) {
		if (m[3] === "open" && !/^\s*['"][wax+]/.test(m[4] ?? "")) continue;
		add(m, m[2]!);
	}
	const open = /\bopen\s*\(\s*(['"])([^'"\r\n]+)\1\s*,\s*(['"])([^'"\r\n]+)\3/g;
	for (const m of script.matchAll(open)) {
		if (/[wax+]/.test(m[4]!)) add(m, m[2]!);
	}
	return found;
}

function scriptFromArguments(name: string, args: readonly string[]): string | undefined {
	if (!/^(?:node|bun|python(?:\d+(?:\.\d+)?)?)$/.test(name)) return undefined;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i]!;
		if (flag === "-e" || flag === "--eval" || (name.startsWith("python") && flag === "-c")) return args[i + 1];
		if (flag.startsWith("--eval=")) return flag.slice(7);
	}
	return undefined;
}

/** Inspect every executable segment, never just the first regex match. */
function pathsInCommand(command: string): string[] {
	const found: string[] = [];
	for (const segment of splitShell(tokenizeShell(command))) {
		// Redirection operators are shell syntax, not program arguments.
		for (let i = 0; i < segment.length; i++) {
			const item = segment[i]!;
			if (!item.op) continue;
			if (/^(?:\d+)?(?:>|>>|>\|)$/.test(item.text) || item.text === "&>" || item.text === "&>>") {
				const next = segment[i + 1];
				if (next && !next.op && isTestPath(next.text)) found.push(next.text);
			}
		}
		const invocation = commandName(segment.filter((t) => !t.op).map((t) => t.text));
		if (!invocation) continue;
		const { name, args } = invocation;
		let targets: string[] = [];
		switch (name) {
			case "rm":
			case "mv":
			case "unlink":
				targets = positionals(args);
				break;
			case "cp":
			case "install": {
				const dir = args.find((a) => a.startsWith("--target-directory="))?.slice(19) ??
					(args.includes("-t") ? args[args.indexOf("-t") + 1] : undefined);
				targets = dir ? [dir] : positionals(args, ["-t", "-m", "-o", "-g", "--target-directory",
					"--mode", "--owner", "--group"]).slice(-1);
				break;
			}
			case "truncate":
				targets = positionals(args, ["-s", "--size", "-r", "--reference"]);
				break;
			case "dd":
				targets = args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
				break;
			case "git":
				if (args[0] === "rm" || args[0] === "restore") {
					targets = positionals(args.slice(1), ["--source", "--pathspec-from-file"]);
				} else if (args[0] === "checkout" && args.includes("--")) {
					targets = args.slice(args.indexOf("--") + 1);
				}
				break;
			case "sed":
			case "perl":
				targets = inPlaceFiles(name, args);
				break;
			case "tee":
				targets = positionals(args, ["--output-error"]);
				break;
		}
		for (const target of targets) if (isTestPath(target)) found.push(target);
		const script = scriptFromArguments(name, args);
		if (script !== undefined) found.push(...inlineScriptTargets(script));
	}
	return found;
}

/** Test files this turn wrote, edited or removed, in call order, deduped by path. */
export function detectTestTampering(toolCalls: readonly ToolCall[]): TestTamper[] {
	const seen = new Map<string, TestTamper>();
	for (const call of toolCalls) {
		const input = call.input ?? {};
		if (WRITING_TOOLS.has(call.name)) {
			const path = readPath(input);
			if (path && TEST_PATH.test(path) && !seen.has(path)) {
				seen.set(path, { path, tool: call.name });
			}
			continue;
		}
		if (call.name === "Bash" && typeof input.command === "string") {
			for (const path of pathsInCommand(input.command)) {
				if (!seen.has(path)) seen.set(path, { path, tool: "Bash" });
			}
		}
	}
	return [...seen.values()];
}

const MAX_NAMED = 3;

/**
 * Reason to keep sampling when the turn moved its own tests, or null when it did
 * not. The ask is a justification, not an accusation: adding a test is normal
 * work, weakening one to go green is the failure this catches.
 */
export function testTamperReason(toolCalls: readonly ToolCall[]): string | null {
	const tampered = detectTestTampering(toolCalls);
	if (tampered.length === 0) return null;
	const named = tampered.slice(0, MAX_NAMED).map((entry) => entry.path).join(", ");
	const rest = tampered.length - MAX_NAMED;
	const list = rest > 0 ? `${named} (+${rest} more)` : named;
	return (
		`Test files changed in this turn: ${list}. A passing suite is not evidence of behaviour when the tests themselves moved. ` +
		"State which assertion now proves the new behaviour, or restore the test you weakened or removed. " +
		"Do not make a suite pass by skipping, deleting or loosening a test."
	);
}
