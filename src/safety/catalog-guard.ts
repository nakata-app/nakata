/**
 * Shared declarative catalog evaluator for pre-dispatch safety guards.
 * Consumes the canonical `policy-catalog.json` shared with AgentGuard.
 */
import { posix } from "node:path";
import catalog from "./policy-catalog.json" with { type: "json" };

export interface GuardCall {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
	cwd?: string;
	workspaceRoot?: string;
}

export type GuardVerdict = { verdict: "ALLOW" | "BLOCK"; reason: string };

interface CommandRuleSpec {
	tools: string[];
	p0_in?: string[];
	p1_in?: string[];
	p2_in?: string[];
	any_in_low?: string[];
	any_ends_with?: string[];
	joined_includes_any?: string[];
	joined_regex?: string;
	joined_regex_all?: string[];
	rule_id: string;
	reason: string;
}

interface DomainSpec {
	allow_reason: string;
	refusal_fallback: string;
	path_reason: string;
	env_reason: string;
	max_chars?: number;
	named_tools: string[];
	tool_aliases?: Record<string, string[]>;
	paths: Array<{ pattern: string; rule_id: string }>;
	env_vars: Array<{ pattern: string; rule_id: string }>;
	commands: CommandRuleSpec[];
}

interface CompiledDomain {
	spec: DomainSpec;
	namedTool: RegExp;
	pathRegexes: RegExp[];
	envRegexes: RegExp[];
	commands: Array<{
		tools: Set<string>;
		p0In: Set<string> | null;
		p1In: Set<string> | null;
		p2In: Set<string> | null;
		anyInLow: string[] | null;
		anyEndsWith: string[] | null;
		joinedIncludesAny: string[] | null;
		joinedRegex: RegExp | null;
		joinedRegexAll: RegExp[];
		reason: string;
	}>;
}

const deny = (reason: string): never => {
	throw new Error(reason);
};
const normalize = (s: string) => s.toLowerCase().replace(/[_ .-]/g, "");
const executable = (s: string) => posix.basename(s).toLowerCase();

const mutation =
	/(?:^|__|[_.-])(?:write|edit|patch|delete|remove|rename|move|copy|upload|mkdir|chmod|truncate|replace|append|writefile|editfile|filewrite|appendfile|multiedit|applypatch)(?:$|__|[_.-])/i;
const execution =
	/(?:^|__|[_.-])(?:bash|sh|zsh|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const reading =
	/(?:^|__|[_.-])(?:read|readfile|read_file|readmultiplefiles|read_multiple_files|cat|download|open|view)(?:$|__|[_.-])/i;
const pathKey =
	/^(?:paths?|file(?:paths?|names?)?|directory|directories|dir|source|target|destination|src|dest|dst|from|to|(?:source|target|destination|output|input|local|remote|src|dest|dst)(?:file|path|dir)s?|uri|url)$/;
const cmdKey = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const wrapperRe = /^(?:env|sudo|command|exec|nohup|time|builtin|--|-i|-n)$/;
const shellRe = /^(?:sh|bash|zsh|dash|ksh|fish)$/;
const bidiOrNullRe = /[\u0000\u202e\u202d\u2066-\u2069]/;

const compiledCache = new Map<string, CompiledDomain>();

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getCompiledDomain(domain: string): CompiledDomain {
	const cached = compiledCache.get(domain);
	if (cached) return cached;
	const domains = catalog.domains as Record<string, DomainSpec>;
	const spec = domains[domain];
	if (!spec) throw new Error(`unknown policy catalog domain: ${domain}`);
	const namedPat = spec.named_tools.map(escapeRegex).join("|");
	const compiled: CompiledDomain = {
		spec,
		namedTool: new RegExp(`^(?:${namedPat})$`, "i"),
		pathRegexes: spec.paths.map((p) => new RegExp(p.pattern, "i")),
		envRegexes: spec.env_vars.map((e) => new RegExp(e.pattern, "i")),
		commands: spec.commands.map((c) => ({
			tools: new Set(c.tools),
			p0In: c.p0_in ? new Set(c.p0_in) : null,
			p1In: c.p1_in ? new Set(c.p1_in) : null,
			p2In: c.p2_in ? new Set(c.p2_in) : null,
			anyInLow: c.any_in_low ?? null,
			anyEndsWith: c.any_ends_with ?? null,
			joinedIncludesAny: c.joined_includes_any ?? null,
			joinedRegex: c.joined_regex ? new RegExp(c.joined_regex) : null,
			joinedRegexAll: (c.joined_regex_all ?? []).map((p) => new RegExp(p)),
			reason: c.reason,
		})),
	};
	compiledCache.set(domain, compiled);
	return compiled;
}

function checkProtectedPath(compiled: CompiledDomain, raw: string, call: GuardCall): void {
	let p = raw.replace(/^(?:of|if)=/i, "");
	if (/^file:/i.test(p)) {
		try {
			p = decodeURIComponent(new URL(p).pathname);
		} catch {
			deny("invalid file target");
		}
	}
	const expanded = p.replace(/^~(?=\/|$)/, "/home/user");
	const resolved = posix.resolve(call.cwd ?? call.workspaceRoot ?? "/", expanded);
	for (const rx of compiled.pathRegexes) {
		if (rx.test(resolved)) {
			deny(compiled.spec.path_reason);
		}
	}
}

function inspectWords(compiled: CompiledDomain, words: string[], call: GuardCall, depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (
		i < words.length &&
		(/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || wrapperRe.test(executable(words[i]!)))
	) {
		for (const envRx of compiled.envRegexes) {
			if (envRx.test(words[i]!)) {
				deny(compiled.spec.env_reason);
			}
		}
		i++;
	}
	let tool = executable(words[i] ?? "");
	if (!tool) return;
	let args = words.slice(i + 1);
	const alias = compiled.spec.tool_aliases?.[tool];
	if (alias && alias.length === 2 && args.length > 0 && executable(args[0]!) === alias[0]) {
		tool = alias[1]!;
		args = args.slice(1);
	}
	const lower = args.map((a) => a.toLowerCase());
	const joined = lower.join(" ");
	const pos = lower.filter((a) => !a.startsWith("-"));
	const p0 = pos[0] ?? "";
	const p1 = pos[1] ?? "";
	const p2 = pos[2] ?? "";

	for (const rule of compiled.commands) {
		if (!rule.tools.has("*") && !rule.tools.has(tool)) continue;
		if (rule.p0In !== null && !rule.p0In.has(p0)) continue;
		if (rule.p1In !== null && !rule.p1In.has(p1)) continue;
		if (rule.p2In !== null && !rule.p2In.has(p2)) continue;
		if (rule.anyInLow !== null && !rule.anyInLow.some((w) => lower.includes(w))) continue;
		if (rule.anyEndsWith !== null && !rule.anyEndsWith.some((suf) => lower.some((a) => a.endsWith(suf)))) continue;
		if (rule.joinedIncludesAny !== null && !rule.joinedIncludesAny.some((sub) => joined.includes(sub))) continue;
		if (rule.joinedRegex !== null && !rule.joinedRegex.test(joined)) continue;
		if (rule.joinedRegexAll.length > 0 && !rule.joinedRegexAll.every((rx) => rx.test(joined))) continue;
		deny(rule.reason);
	}

	if (shellRe.test(tool)) {
		const at = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) inspectCommandString(compiled, args[at + 1] ?? "", call, depth + 1);
	}
	for (let j = 0; j < args.length; j++) {
		const a = args[j]!;
		if (/^(?:>|>>|>\||<)$/.test(a) && args[j + 1]) checkProtectedPath(compiled, args[j + 1]!, call);
		if (!a.startsWith("-")) checkProtectedPath(compiled, a, call);
	}
}

/** Extract balanced `$(...)` and backtick bodies so nested commands are inspected too. */
function commandSubstitutions(raw: string): string[] {
	const inner: string[] = [];
	for (let s = raw.indexOf("$("); s !== -1; s = raw.indexOf("$(", s + 2)) {
		let nesting = 1;
		let i = s + 2;
		for (; i < raw.length && nesting > 0; i++) {
			if (raw[i] === "(") nesting++;
			else if (raw[i] === ")") nesting--;
		}
		if (nesting === 0) inner.push(raw.slice(s + 2, i - 1));
	}
	for (const m of raw.matchAll(/`([^`]*)`/g)) inner.push(m[1]!);
	return inner;
}

function inspectCommandString(compiled: CompiledDomain, raw: string, call: GuardCall, depth = 0): void {
	if (depth > 8) deny("command nesting");
	for (const inner of commandSubstitutions(raw)) inspectCommandString(compiled, inner, call, depth + 1);
	let words: string[] = [];
	let word = "";
	let quote = "";
	const flush = () => {
		if (word) words.push(word);
		word = "";
	};
	const end = () => {
		flush();
		inspectWords(compiled, words, call, depth);
		words = [];
	};
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = "";
			else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "#" && !word) {
			while (i + 1 < raw.length && raw[i + 1] !== "\n") i++;
		} else if (ch === ">" || ch === "<") {
			flush();
			words.push(ch === ">" && (raw[i + 1] === ">" || raw[i + 1] === "|") ? ch + raw[++i] : ch);
		} else if (/[;&|()\n`]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
}

export function evaluateCatalogSafety(domain: string, call: GuardCall): GuardVerdict {
	const compiled = getCompiledDomain(domain);
	const name = call.name.split("__").at(-1) ?? "";
	const named = compiled.namedTool.test(name) ? name : undefined;
	const exec = execution.test(call.name) || !!named;
	const mcp = /^mcp__/i.test(call.name);
	let mutating = mutation.test(call.name);
	const read = reading.test(call.name);
	const allow = (): GuardVerdict => ({ verdict: "ALLOW", reason: compiled.spec.allow_reason });
	if (!mcp && !exec && !mutating && !read) return allow();

	const maxChars = compiled.spec.max_chars ?? 1048576;
	try {
		let nodes = 0;
		let chars = 0;
		const active = new Set<object>();
		const paths: string[] = [];

		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > maxChars) deny("argument size");
				if (bidiOrNullRe.test(value)) deny("control or bidi character");
				if (pathKey.test(key) || (depth === 0 && (mutating || read))) paths.push(value);
				if (mcp && /^(?:action|operation|verb)$/.test(key) && mutation.test(value)) mutating = true;
				if ((exec || mcp) && (cmdKey.test(key) || (depth === 0 && exec))) {
					inspectCommandString(compiled, value, call);
					if (named && /^(?:command|cmd|script|shellcommand)$/.test(key)) {
						inspectCommandString(compiled, `${named} ${value}`, call);
					}
				}
				return;
			}
			if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return;
			if (typeof value !== "object" || active.has(value)) deny("cyclic arguments");
			const obj = value as object;
			active.add(obj);
			const entries = Object.keys(obj).map((k) => {
				const d = Object.getOwnPropertyDescriptor(obj, k);
				if (!d || "get" in d || "set" in d || !("value" in d)) deny("accessor property");
				return [normalize(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const exe = get("executable");
			const argv = get("argv", "args", "arguments");
			if (typeof exe === "string" && Array.isArray(argv) && argv.every((v) => typeof v === "string")) {
				inspectWords(compiled, [exe, ...argv], call, 0);
			}
			if (named && !Array.isArray(obj)) {
				const verb = get("action", "operation", "verb", "subcommand");
				const flags = get("flags", "options");
				const words = [named];
				if (typeof verb === "string") words.push(verb);
				if (Array.isArray(flags) && flags.every((v) => typeof v === "string")) words.push(...flags);
				inspectWords(compiled, words, call, 0);
			}
			if (
				Array.isArray(obj) &&
				(exec || mcp) &&
				(cmdKey.test(key) || (depth === 0 && exec)) &&
				entries.every(([, v]) => typeof v === "string")
			) {
				const words = entries.map(([, v]) => v as string);
				inspectWords(compiled, words, call, 0);
				if (named) inspectWords(compiled, [named, ...words], call, 0);
			}
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};

		walk(call.args);
		if (mutating || read || mcp) {
			for (const p of paths) checkProtectedPath(compiled, p, call);
		}
		return allow();
	} catch (err) {
		return {
			verdict: "BLOCK",
			reason: err instanceof Error ? err.message : compiled.spec.refusal_fallback,
		};
	}
}
