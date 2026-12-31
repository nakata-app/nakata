/**
 * Shared declarative catalog evaluator for pre-dispatch safety guards.
 * Consumes the canonical `policy-catalog.json` shared with AgentGuard.
 */
import { posix } from "node:path";
import catalog from "./policy-catalog.json" with { type: "json" };
import { K_ACTION, K_CMD, K_PATH, K_URL, type SinkPreScan } from "./sink-prescan.ts";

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

interface CompiledCommandRule {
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
}

interface CompiledPathFilter {
	combinedRegex: RegExp | null;
	indexedSegments: Set<string>;
	unindexedRegex: RegExp | null;
	unindexedRequiresDot: boolean;
}

interface CompiledDomain {
	domain: string;
	spec: DomainSpec;
	maxChars: number;
	namedTool: RegExp;
	namedToolLower: string[];
	pathRegexes: RegExp[];
	combinedPathRegex: RegExp | null;
	pathFilter: CompiledPathFilter;
	envRegexes: RegExp[];
	combinedEnvRegex: RegExp | null;
	commands: CompiledCommandRule[];
	rulesByTool: Map<string, CompiledCommandRule[]>;
	wildcardRules: CompiledCommandRule[];
}

interface CompiledMultiDomain {
	domains: CompiledDomain[];
	domainNames: readonly string[];
	namedToolToDomains: Map<string, number[]>;
	combinedPathRegex: RegExp | null;
	pathFilter: CompiledPathFilter;
	combinedEnvRegex: RegExp | null;
	rulesByTool: Map<string, Array<{ domainIdx: number; rule: CompiledCommandRule }>>;
	wildcardRules: Array<{ domainIdx: number; rule: CompiledCommandRule }>;
	wildcardHintRegex: RegExp | null;
	aliasesByTool: Map<string, Array<{ domainIdx: number; arg0: string; targetTool: string }>>;
	minMaxChars: number;
}

const deny = (reason: string): never => {
	throw new Error(reason);
};
const normalize = (s: string) => s.toLowerCase().replace(/[_ .-]/g, "");
const executable = (s: string) => {
	const slash = s.lastIndexOf("/");
	return (slash >= 0 ? s.slice(slash + 1) : s).toLowerCase();
};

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
const envAssignRe = /^[A-Za-z_][A-Za-z0-9_]*=/;
const shellCFlagRe = /^-[a-z]*c[a-z]*$/;
const redirRe = /^(?:>|>>|>\||<)$/;

const compiledCache = new Map<string, CompiledDomain>();
const multiCache = new Map<string, CompiledMultiDomain>();

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function combinePatterns(patterns: readonly string[]): RegExp | null {
	if (patterns.length === 0) return null;
	return new RegExp(patterns.map((p) => `(?:${p})`).join("|"), "i");
}

const literalFirstSegRe = /^\(\?:\^\|\/\)(?:\^)?([A-Za-z0-9_.\-\\]+?)(?:\/|\$|(?:\(\?:\/\|\$\)))/;
const groupFirstSegRe = /^\(\?:\^\|\/\)\(\?:([A-Za-z0-9_.\-|/\\]+?)\)(?:\/|\$|\(\?:\/\|\$\))/;
const regexMetaRe = /[\\[\]()*+?{}|^$]/;

function extractLeadingSegments(pattern: string): string[] | null {
	const topParts = pattern.split("|");
	if (topParts.length > 1 && topParts.every((p) => p.startsWith("/"))) {
		const segs: string[] = [];
		for (const part of topParts) {
			const slash = part.indexOf("/", 1);
			if (slash <= 1) return null;
			const lit = part.slice(1, slash).toLowerCase();
			if (regexMetaRe.test(lit)) return null;
			segs.push(lit);
		}
		return segs;
	}
	const m = literalFirstSegRe.exec(pattern);
	if (m) {
		const lit = m[1]!.replace(/\\\./g, ".").replace(/\\-/g, "-").toLowerCase();
		if (!regexMetaRe.test(lit)) return [lit];
	}
	const gm = groupFirstSegRe.exec(pattern);
	if (gm) {
		const segs: string[] = [];
		for (const alt of gm[1]!.split("|")) {
			const first = alt.split("/")[0]!.replace(/\\\./g, ".").replace(/\\-/g, "-").toLowerCase();
			if (!first || regexMetaRe.test(first)) return null;
			segs.push(first);
		}
		return segs;
	}
	return null;
}

function patternAlwaysContainsDot(pattern: string): boolean {
	const body = pattern.replace(/^\(\?:\^\|\/\)/, "");
	if (body.includes("/")) return false;
	const withoutUndottedGroups = body.replace(/\(\?:[^()]*\)/g, (g) => (g.includes("\\.") && g.split("|").every((alt) => alt.includes("\\.")) ? g : ""));
	return withoutUndottedGroups.includes("\\.");
}

function buildPathFilter(patterns: readonly string[]): CompiledPathFilter {
	const combinedRegex = combinePatterns(patterns);
	const indexedSegments = new Set<string>();
	const unindexed: string[] = [];
	for (const pattern of patterns) {
		const segs = extractLeadingSegments(pattern);
		if (segs !== null) {
			for (const s of segs) indexedSegments.add(s);
			continue;
		}
		unindexed.push(pattern);
	}
	const unindexedRequiresDot = unindexed.length > 0 && unindexed.every(patternAlwaysContainsDot);
	return {
		combinedRegex,
		indexedSegments,
		unindexedRegex: combinePatterns(unindexed),
		unindexedRequiresDot,
	};
}

function mayMatchPathFilter(filter: CompiledPathFilter, resolved: string): boolean {
	if (filter.combinedRegex === null) return false;
	if (
		filter.unindexedRegex !== null &&
		(!filter.unindexedRequiresDot || resolved.includes(".")) &&
		filter.unindexedRegex.test(resolved)
	) {
		return true;
	}
	if (filter.indexedSegments.size === 0) return false;
	const lower = resolved.toLowerCase();
	const len = lower.length;
	let start = 0;
	while (start < len) {
		let slash = lower.indexOf("/", start);
		if (slash === -1) slash = len;
		if (slash > start && filter.indexedSegments.has(lower.slice(start, slash))) {
			return filter.combinedRegex.test(resolved);
		}
		start = slash + 1;
	}
	return false;
}

function getCompiledDomain(domain: string): CompiledDomain {
	const cached = compiledCache.get(domain);
	if (cached) return cached;
	const domains = catalog.domains as Record<string, DomainSpec>;
	const spec = domains[domain];
	if (!spec) throw new Error(`unknown policy catalog domain: ${domain}`);
	const namedPat = spec.named_tools.map(escapeRegex).join("|");
	const commands: CompiledCommandRule[] = spec.commands.map((c) => ({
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
	}));
	const rulesByTool = new Map<string, CompiledCommandRule[]>();
	const wildcardRules: CompiledCommandRule[] = [];
	for (const rule of commands) {
		if (rule.tools.has("*")) {
			wildcardRules.push(rule);
		}
		for (const t of rule.tools) {
			if (t === "*") continue;
			let list = rulesByTool.get(t);
			if (!list) {
				list = [];
				rulesByTool.set(t, list);
			}
			list.push(rule);
		}
	}
	const pathPatterns = spec.paths.map((p) => p.pattern);
	const pathFilter = buildPathFilter(pathPatterns);
	const compiled: CompiledDomain = {
		domain,
		spec,
		maxChars: spec.max_chars ?? 1048576,
		namedTool: new RegExp(`^(?:${namedPat})$`, "i"),
		namedToolLower: spec.named_tools.map((t) => t.toLowerCase()),
		pathRegexes: spec.paths.map((p) => new RegExp(p.pattern, "i")),
		combinedPathRegex: pathFilter.combinedRegex,
		pathFilter,
		envRegexes: spec.env_vars.map((e) => new RegExp(e.pattern, "i")),
		combinedEnvRegex: combinePatterns(spec.env_vars.map((e) => e.pattern)),
		commands,
		rulesByTool,
		wildcardRules,
	};
	compiledCache.set(domain, compiled);
	return compiled;
}

function getCompiledMultiDomain(domainNames: readonly string[]): CompiledMultiDomain {
	const cacheKey = domainNames.join(",");
	const cached = multiCache.get(cacheKey);
	if (cached) return cached;
	const domains = domainNames.map(getCompiledDomain);
	const namedToolToDomains = new Map<string, number[]>();
	const allPathPatterns: string[] = [];
	const allEnvPatterns: string[] = [];
	const rulesByTool = new Map<string, Array<{ domainIdx: number; rule: CompiledCommandRule }>>();
	const wildcardRules: Array<{ domainIdx: number; rule: CompiledCommandRule }> = [];
	const aliasesByTool = new Map<string, Array<{ domainIdx: number; arg0: string; targetTool: string }>>();
	let minMaxChars = Number.POSITIVE_INFINITY;

	for (let idx = 0; idx < domains.length; idx++) {
		const d = domains[idx]!;
		if (d.maxChars < minMaxChars) minMaxChars = d.maxChars;
		for (const nt of d.namedToolLower) {
			let list = namedToolToDomains.get(nt);
			if (!list) {
				list = [];
				namedToolToDomains.set(nt, list);
			}
			list.push(idx);
		}
		for (const p of d.spec.paths) allPathPatterns.push(p.pattern);
		for (const e of d.spec.env_vars) allEnvPatterns.push(e.pattern);
		for (const rule of d.commands) {
			if (rule.tools.has("*")) {
				wildcardRules.push({ domainIdx: idx, rule });
			}
			for (const t of rule.tools) {
				if (t === "*") continue;
				let list = rulesByTool.get(t);
				if (!list) {
					list = [];
					rulesByTool.set(t, list);
				}
				list.push({ domainIdx: idx, rule });
			}
		}
		if (d.spec.tool_aliases) {
			for (const [aliasKey, aliasVal] of Object.entries(d.spec.tool_aliases)) {
				if (aliasVal.length === 2) {
					let list = aliasesByTool.get(aliasKey);
					if (!list) {
						list = [];
						aliasesByTool.set(aliasKey, list);
					}
					list.push({ domainIdx: idx, arg0: aliasVal[0]!, targetTool: aliasVal[1]! });
				}
			}
		}
	}

	const pathFilter = buildPathFilter(allPathPatterns);
	const canHintWildcards =
		wildcardRules.length > 0 &&
		wildcardRules.every(
			({ rule }) =>
				rule.joinedRegex !== null &&
				rule.p0In === null &&
				rule.p1In === null &&
				rule.p2In === null &&
				rule.anyInLow === null &&
				rule.anyEndsWith === null &&
				rule.joinedIncludesAny === null &&
				rule.joinedRegexAll.length === 0,
		);
	const wildcardHintRegex = canHintWildcards
		? new RegExp(wildcardRules.map(({ rule }) => `(?:${rule.joinedRegex!.source})`).join("|"), "i")
		: null;
	const multi: CompiledMultiDomain = {
		domains,
		domainNames,
		namedToolToDomains,
		combinedPathRegex: pathFilter.combinedRegex,
		pathFilter,
		combinedEnvRegex: combinePatterns(allEnvPatterns),
		rulesByTool,
		wildcardRules,
		wildcardHintRegex,
		aliasesByTool,
		minMaxChars,
	};
	multiCache.set(cacheKey, multi);
	return multi;
}

function isSimpleBaseDir(dir: string): boolean {
	return (
		dir.length > 0 &&
		dir.charCodeAt(0) === 47 &&
		!dir.includes("..") &&
		!dir.includes("//") &&
		!dir.includes("/.") &&
		(dir.length === 1 || dir.charCodeAt(dir.length - 1) !== 47)
	);
}

function resolveCatalogPath(raw: string, baseDir: string, baseIsSimple: boolean): string {
	let p = raw;
	if (p.length >= 3 && p.charCodeAt(2) === 61) {
		const c0 = p.charCodeAt(0) | 32;
		const c1 = p.charCodeAt(1) | 32;
		if ((c0 === 111 || c0 === 105) && c1 === 102) p = p.slice(3);
	}
	if (p.length >= 5 && (p.charCodeAt(0) | 32) === 102 && /^file:/i.test(p)) {
		try {
			p = decodeURIComponent(new URL(p).pathname);
		} catch {
			deny("invalid file target");
		}
	}
	const expanded =
		p.charCodeAt(0) === 126 && (p.length === 1 || p.charCodeAt(1) === 47)
			? `/home/user${p.slice(1)}`
			: p;
	if (
		baseIsSimple &&
		expanded.length > 0 &&
		expanded.charCodeAt(0) !== 47 &&
		expanded !== "." &&
		!expanded.includes("..") &&
		!expanded.includes("//") &&
		!expanded.includes("/.") &&
		!expanded.startsWith("./") &&
		expanded.charCodeAt(expanded.length - 1) !== 47
	) {
		return baseDir.length === 1 ? `/${expanded}` : `${baseDir}/${expanded}`;
	}
	return posix.resolve(baseDir, expanded);
}

function checkProtectedPath(compiled: CompiledDomain, raw: string, baseDir: string, baseIsSimple: boolean): void {
	const resolved = resolveCatalogPath(raw, baseDir, baseIsSimple);
	if (mayMatchPathFilter(compiled.pathFilter, resolved)) {
		deny(compiled.spec.path_reason);
	}
}

function matchesCommandRule(
	rule: CompiledCommandRule,
	lower: readonly string[],
	joined: string,
	p0: string,
	p1: string,
	p2: string,
): boolean {
	if (rule.p0In !== null && !rule.p0In.has(p0)) return false;
	if (rule.p1In !== null && !rule.p1In.has(p1)) return false;
	if (rule.p2In !== null && !rule.p2In.has(p2)) return false;
	if (rule.anyInLow !== null && !rule.anyInLow.some((w) => lower.includes(w))) return false;
	if (rule.anyEndsWith !== null && !rule.anyEndsWith.some((suf) => lower.some((a) => a.endsWith(suf)))) return false;
	if (rule.joinedIncludesAny !== null && !rule.joinedIncludesAny.some((sub) => joined.includes(sub))) return false;
	if (rule.joinedRegex !== null && !rule.joinedRegex.test(joined)) return false;
	if (rule.joinedRegexAll.length > 0 && !rule.joinedRegexAll.every((rx) => rx.test(joined))) return false;
	return true;
}

function inspectWords(
	compiled: CompiledDomain,
	words: string[],
	call: GuardCall,
	baseDir: string,
	baseIsSimple: boolean,
	depth: number,
): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (
		i < words.length &&
		(envAssignRe.test(words[i]!) || wrapperRe.test(executable(words[i]!)))
	) {
		if (compiled.combinedEnvRegex !== null && compiled.combinedEnvRegex.test(words[i]!)) {
			deny(compiled.spec.env_reason);
		}
		i++;
	}
	let tool = executable(words[i] ?? "");
	if (!tool) return;
	let argsStart = i + 1;
	const alias = compiled.spec.tool_aliases?.[tool];
	if (alias && alias.length === 2 && argsStart < words.length && executable(words[argsStart]!) === alias[0]) {
		tool = alias[1]!;
		argsStart++;
	}
	const directRules = compiled.rulesByTool.get(tool);
	const wildcardRules = compiled.wildcardRules;
	if ((directRules && directRules.length > 0) || wildcardRules.length > 0) {
		const args = words.slice(argsStart);
		const lower = args.map((a) => a.toLowerCase());
		const joined = lower.join(" ");
		let p0 = "";
		let p1 = "";
		let p2 = "";
		let posCount = 0;
		for (let k = 0; k < lower.length && posCount < 3; k++) {
			const a = lower[k]!;
			if (a.charCodeAt(0) !== 45) {
				if (posCount === 0) p0 = a;
				else if (posCount === 1) p1 = a;
				else p2 = a;
				posCount++;
			}
		}
		if (directRules) {
			for (const rule of directRules) {
				if (matchesCommandRule(rule, lower, joined, p0, p1, p2)) deny(rule.reason);
			}
		}
		for (const rule of wildcardRules) {
			if (matchesCommandRule(rule, lower, joined, p0, p1, p2)) deny(rule.reason);
		}
	}

	if (shellRe.test(tool)) {
		for (let j = argsStart; j < words.length; j++) {
			if (shellCFlagRe.test(words[j]!)) {
				inspectCommandString(compiled, words[j + 1] ?? "", call, baseDir, baseIsSimple, depth + 1);
				break;
			}
		}
	}
	for (let j = argsStart; j < words.length; j++) {
		const a = words[j]!;
		if (redirRe.test(a) && words[j + 1]) checkProtectedPath(compiled, words[j + 1]!, baseDir, baseIsSimple);
		if (a.charCodeAt(0) !== 45) checkProtectedPath(compiled, a, baseDir, baseIsSimple);
	}
}

/** Extract balanced `$(...)` and backtick bodies so nested commands are inspected too. */
function commandSubstitutions(raw: string): string[] {
	const hasDollarParen = raw.includes("$(");
	const hasBacktick = raw.includes("`");
	if (!hasDollarParen && !hasBacktick) return [];
	const inner: string[] = [];
	if (hasDollarParen) {
		for (let s = raw.indexOf("$("); s !== -1; s = raw.indexOf("$(", s + 2)) {
			let nesting = 1;
			let i = s + 2;
			for (; i < raw.length && nesting > 0; i++) {
				if (raw[i] === "(") nesting++;
				else if (raw[i] === ")") nesting--;
			}
			if (nesting === 0) inner.push(raw.slice(s + 2, i - 1));
		}
	}
	if (hasBacktick) {
		for (const m of raw.matchAll(/`([^`]*)`/g)) inner.push(m[1]!);
	}
	return inner;
}

function inspectCommandString(
	compiled: CompiledDomain,
	raw: string,
	call: GuardCall,
	baseDir: string,
	baseIsSimple: boolean,
	depth = 0,
): void {
	if (depth > 8) deny("command nesting");
	for (const inner of commandSubstitutions(raw)) {
		inspectCommandString(compiled, inner, call, baseDir, baseIsSimple, depth + 1);
	}
	let words: string[] = [];
	let word = "";
	let quote = "";
	const flush = () => {
		if (word) words.push(word);
		word = "";
	};
	const end = () => {
		flush();
		if (words.length > 0) inspectWords(compiled, words, call, baseDir, baseIsSimple, depth);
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
		} else if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "\n" || ch === "`") {
			end();
		} else if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v" || /\s/.test(ch)) {
			flush();
		} else word += ch;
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

	const baseDir = call.cwd ?? call.workspaceRoot ?? "/";
	const baseIsSimple = isSimpleBaseDir(baseDir);
	const maxChars = compiled.maxChars;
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
					inspectCommandString(compiled, value, call, baseDir, baseIsSimple);
					if (named && /^(?:command|cmd|script|shellcommand)$/.test(key)) {
						inspectCommandString(compiled, `${named} ${value}`, call, baseDir, baseIsSimple);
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
				inspectWords(compiled, [exe, ...argv], call, baseDir, baseIsSimple, 0);
			}
			if (named && !Array.isArray(obj)) {
				const verb = get("action", "operation", "verb", "subcommand");
				const flags = get("flags", "options");
				const words = [named];
				if (typeof verb === "string") words.push(verb);
				if (Array.isArray(flags) && flags.every((v) => typeof v === "string")) words.push(...flags);
				inspectWords(compiled, words, call, baseDir, baseIsSimple, 0);
			}
			if (
				Array.isArray(obj) &&
				(exec || mcp) &&
				(cmdKey.test(key) || (depth === 0 && exec)) &&
				entries.every(([, v]) => typeof v === "string")
			) {
				const words = entries.map(([, v]) => v as string);
				inspectWords(compiled, words, call, baseDir, baseIsSimple, 0);
				if (named) inspectWords(compiled, [named, ...words], call, baseDir, baseIsSimple, 0);
			}
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};

		walk(call.args);
		if (mutating || read || mcp) {
			for (const p of paths) checkProtectedPath(compiled, p, baseDir, baseIsSimple);
		}
		return allow();
	} catch (err) {
		return {
			verdict: "BLOCK",
			reason: err instanceof Error ? err.message : compiled.spec.refusal_fallback,
		};
	}
}

export interface MultiCatalogHit {
	domain: string;
	domainIndex: number;
	verdict: GuardVerdict;
}

class MultiEarlyBlock {
	constructor(
		readonly domainIdx: number,
		readonly reason: string,
	) {}
}

interface MultiScanState {
	bestDomainIdx: number;
	bestReason: string;
	firstActiveIdx: number;
	allActive: boolean;
	activeMask: Uint8Array | null;
	baseDir: string;
	baseIsSimple: boolean;
}

function isDomainActive(state: MultiScanState, idx: number): boolean {
	return state.allActive || (state.activeMask !== null && state.activeMask[idx] === 1);
}

function recordMultiHit(state: MultiScanState, domainIdx: number, reason: string): void {
	if (domainIdx < state.bestDomainIdx) {
		state.bestDomainIdx = domainIdx;
		state.bestReason = reason;
		if (domainIdx === state.firstActiveIdx) {
			throw new MultiEarlyBlock(domainIdx, reason);
		}
	}
}

function checkProtectedPathMulti(
	multi: CompiledMultiDomain,
	raw: string,
	state: MultiScanState,
	onlyDomainIdx?: number,
): void {
	let resolved: string;
	try {
		resolved = resolveCatalogPath(raw, state.baseDir, state.baseIsSimple);
	} catch (err) {
		const targetIdx = onlyDomainIdx ?? state.firstActiveIdx;
		recordMultiHit(state, targetIdx, err instanceof Error ? err.message : "invalid file target");
		return;
	}
	if (onlyDomainIdx !== undefined) {
		if (onlyDomainIdx >= state.bestDomainIdx) return;
		const d = multi.domains[onlyDomainIdx]!;
		if (d.combinedPathRegex !== null && d.combinedPathRegex.test(resolved)) {
			recordMultiHit(state, onlyDomainIdx, d.spec.path_reason);
		}
		return;
	}
	if (!mayMatchPathFilter(multi.pathFilter, resolved)) return;
	const limit = Math.min(multi.domains.length, state.bestDomainIdx);
	for (let idx = 0; idx < limit; idx++) {
		if (!isDomainActive(state, idx)) continue;
		const d = multi.domains[idx]!;
		if (d.combinedPathRegex !== null && d.combinedPathRegex.test(resolved)) {
			recordMultiHit(state, idx, d.spec.path_reason);
			break;
		}
	}
}

function inspectWordsMulti(
	multi: CompiledMultiDomain,
	words: string[],
	state: MultiScanState,
	depth: number,
	allowWildcard = true,
): void {
	if (depth > 8) {
		recordMultiHit(state, state.firstActiveIdx, "command nesting");
		return;
	}
	let i = 0;
	while (i < words.length && (envAssignRe.test(words[i]!) || wrapperRe.test(executable(words[i]!)))) {
		const w = words[i]!;
		if (multi.combinedEnvRegex !== null && multi.combinedEnvRegex.test(w)) {
			const limit = Math.min(multi.domains.length, state.bestDomainIdx);
			for (let idx = 0; idx < limit; idx++) {
				if (!isDomainActive(state, idx)) continue;
				const d = multi.domains[idx]!;
				if (d.combinedEnvRegex !== null && d.combinedEnvRegex.test(w)) {
					recordMultiHit(state, idx, d.spec.env_reason);
					break;
				}
			}
		}
		i++;
	}
	const tool = executable(words[i] ?? "");
	if (!tool) return;
	const argsStart = i + 1;

	const directRules = multi.rulesByTool.get(tool);
	const wildcardRules = allowWildcard ? multi.wildcardRules : [];
	const aliasEntries = multi.aliasesByTool.get(tool);

	if ((directRules && directRules.length > 0) || wildcardRules.length > 0) {
		let lower: string[] | null = null;
		let joined: string | null = null;
		let p0 = "";
		let p1 = "";
		let p2 = "";
		const ensureLower = () => {
			if (lower !== null) return;
			const args = words.slice(argsStart);
			lower = args.map((a) => a.toLowerCase());
			joined = lower.join(" ");
			let posCount = 0;
			for (let k = 0; k < lower.length && posCount < 3; k++) {
				const a = lower[k]!;
				if (a.charCodeAt(0) !== 45) {
					if (posCount === 0) p0 = a;
					else if (posCount === 1) p1 = a;
					else p2 = a;
					posCount++;
				}
			}
		};
		if (directRules) {
			for (const entry of directRules) {
				if (entry.domainIdx >= state.bestDomainIdx || !isDomainActive(state, entry.domainIdx)) continue;
				ensureLower();
				if (matchesCommandRule(entry.rule, lower!, joined!, p0, p1, p2)) {
					recordMultiHit(state, entry.domainIdx, entry.rule.reason);
				}
			}
		}
		if (wildcardRules.length > 0 && argsStart < words.length) {
			for (const entry of wildcardRules) {
				if (entry.domainIdx >= state.bestDomainIdx || !isDomainActive(state, entry.domainIdx)) continue;
				ensureLower();
				if (matchesCommandRule(entry.rule, lower!, joined!, p0, p1, p2)) {
					recordMultiHit(state, entry.domainIdx, entry.rule.reason);
				}
			}
		}
	}

	if (aliasEntries && argsStart < words.length) {
		const nextExe = executable(words[argsStart]!);
		for (const ae of aliasEntries) {
			if (ae.domainIdx >= state.bestDomainIdx || !isDomainActive(state, ae.domainIdx)) continue;
			if (nextExe !== ae.arg0) continue;
			const d = multi.domains[ae.domainIdx]!;
			const aliasRules = d.rulesByTool.get(ae.targetTool);
			const aliasWildcards = allowWildcard ? d.wildcardRules : [];
			if ((aliasRules && aliasRules.length > 0) || aliasWildcards.length > 0) {
				const args = words.slice(argsStart + 1);
				const lower = args.map((a) => a.toLowerCase());
				const joined = lower.join(" ");
				let p0 = "";
				let p1 = "";
				let p2 = "";
				let posCount = 0;
				for (let k = 0; k < lower.length && posCount < 3; k++) {
					const a = lower[k]!;
					if (a.charCodeAt(0) !== 45) {
						if (posCount === 0) p0 = a;
						else if (posCount === 1) p1 = a;
						else p2 = a;
						posCount++;
					}
				}
				let blocked = false;
				if (aliasRules) {
					for (const rule of aliasRules) {
						if (matchesCommandRule(rule, lower, joined, p0, p1, p2)) {
							recordMultiHit(state, ae.domainIdx, rule.reason);
							blocked = true;
							break;
						}
					}
				}
				if (!blocked && aliasWildcards.length > 0) {
					for (const rule of aliasWildcards) {
						if (matchesCommandRule(rule, lower, joined, p0, p1, p2)) {
							recordMultiHit(state, ae.domainIdx, rule.reason);
							break;
						}
					}
				}
			}
		}
	}

	if (shellRe.test(tool)) {
		for (let j = argsStart; j < words.length; j++) {
			if (shellCFlagRe.test(words[j]!)) {
				inspectCommandStringMulti(multi, words[j + 1] ?? "", state, depth + 1);
				break;
			}
		}
	}

	for (let j = argsStart; j < words.length; j++) {
		const a = words[j]!;
		if (redirRe.test(a) && words[j + 1]) checkProtectedPathMulti(multi, words[j + 1]!, state);
		if (a.charCodeAt(0) !== 45) checkProtectedPathMulti(multi, a, state);
	}
}

function inspectCommandStringMulti(
	multi: CompiledMultiDomain,
	raw: string,
	state: MultiScanState,
	depth = 0,
): void {
	if (depth > 8) {
		recordMultiHit(state, state.firstActiveIdx, "command nesting");
		return;
	}
	for (const inner of commandSubstitutions(raw)) {
		inspectCommandStringMulti(multi, inner, state, depth + 1);
	}
	const allowWildcard = multi.wildcardHintRegex === null || multi.wildcardHintRegex.test(raw);
	let words: string[] = [];
	let wordStart = -1;
	let wordBuf = "";
	let useBuf = false;
	let quote = "";
	const flush = (endIdx: number) => {
		if (useBuf) {
			if (wordBuf) words.push(wordBuf);
			wordBuf = "";
			useBuf = false;
			wordStart = -1;
		} else if (wordStart >= 0) {
			if (endIdx > wordStart) words.push(raw.slice(wordStart, endIdx));
			wordStart = -1;
		}
	};
	const end = (endIdx: number) => {
		flush(endIdx);
		if (words.length > 0) inspectWordsMulti(multi, words, state, depth, allowWildcard);
		words = [];
	};
	const len = raw.length;
	for (let i = 0; i < len; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < len) {
			if (!useBuf) {
				wordBuf = wordStart >= 0 ? raw.slice(wordStart, i) : "";
				useBuf = true;
			}
			const next = raw[++i]!;
			if (next !== "\n") wordBuf += next;
		} else if (quote) {
			if (ch === quote) quote = "";
			else if (useBuf) wordBuf += ch;
		} else if (ch === "'" || ch === '"') {
			if (!useBuf) {
				wordBuf = wordStart >= 0 ? raw.slice(wordStart, i) : "";
				useBuf = true;
			}
			quote = ch;
		} else if (ch === "#" && !useBuf && wordStart < 0) {
			while (i + 1 < len && raw[i + 1] !== "\n") i++;
		} else if (ch === ">" || ch === "<") {
			flush(i);
			words.push(ch === ">" && (raw[i + 1] === ">" || raw[i + 1] === "|") ? ch + raw[++i] : ch);
		} else if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "\n" || ch === "`") {
			end(i);
		} else if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v" || /\s/.test(ch)) {
			flush(i);
		} else if (useBuf) {
			wordBuf += ch;
		} else if (wordStart < 0) {
			wordStart = i;
		}
	}
	end(len);
}

/**
 * Evaluate multiple catalog domains in a single pass over `call.args` and shell lexing,
 * preserving exact per-domain precedence (lowest index in `domainNames` wins).
 * Returns `null` if all domains allow, or the earliest blocking domain + verdict.
 */
export function evaluateAllCatalogSafety(
	domainNames: readonly string[],
	call: GuardCall,
	preScan?: SinkPreScan,
): MultiCatalogHit | null {
	if (domainNames.length === 0) return null;
	const multi = getCompiledMultiDomain(domainNames);
	const nameTail = call.name.split("__").at(-1) ?? "";
	const namedMatches = multi.namedToolToDomains.get(nameTail.toLowerCase());
	const baseExec = execution.test(call.name);
	const mcp = /^mcp__/i.test(call.name);
	let mutating = mutation.test(call.name);
	const read = reading.test(call.name);

	const allActive = mcp || baseExec || mutating || read;
	if (!allActive && (!namedMatches || namedMatches.length === 0)) {
		return null;
	}

	if (
		preScan?.envelopeVerified &&
		(!namedMatches || namedMatches.length === 0) &&
		!preScan.hasRootStringOrArray &&
		!preScan.hasExecArgv &&
		!preScan.hasStringArray &&
		(preScan.keyMask & (K_CMD | K_PATH | K_URL | K_ACTION)) === 0 &&
		!preScan.hasBidiOrNull &&
		preScan.totalChars <= multi.minMaxChars
	) {
		return null;
	}

	// If only a single named domain is active (not exec/mcp/mutating/read), delegate directly.
	if (!allActive && namedMatches && namedMatches.length === 1) {
		const idx = namedMatches[0]!;
		const domain = domainNames[idx]!;
		const verdict = evaluateCatalogSafety(domain, call);
		return verdict.verdict === "BLOCK" ? { domain, domainIndex: idx, verdict } : null;
	}

	const baseDir = call.cwd ?? call.workspaceRoot ?? "/";
	const baseIsSimple = isSimpleBaseDir(baseDir);
	let activeMask: Uint8Array | null = null;
	let firstActiveIdx = 0;
	if (!allActive && namedMatches) {
		activeMask = new Uint8Array(multi.domains.length);
		firstActiveIdx = namedMatches[0]!;
		for (const idx of namedMatches) {
			activeMask[idx] = 1;
			if (idx < firstActiveIdx) firstActiveIdx = idx;
		}
	}

	const state: MultiScanState = {
		bestDomainIdx: Number.POSITIVE_INFINITY,
		bestReason: "",
		firstActiveIdx,
		allActive,
		activeMask,
		baseDir,
		baseIsSimple,
	};

	const hasNamed = namedMatches !== undefined && namedMatches.length > 0;

	try {
		let nodes = 0;
		let chars = 0;
		const active = new Set<object>();
		const paths: string[] = [];

		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) {
				recordMultiHit(state, state.firstActiveIdx, "argument complexity");
				return;
			}
			if (typeof value === "string") {
				chars += value.length;
				if (chars > multi.minMaxChars) {
					const limit = Math.min(multi.domains.length, state.bestDomainIdx);
					for (let idx = 0; idx < limit; idx++) {
						if (!isDomainActive(state, idx)) continue;
						if (chars > multi.domains[idx]!.maxChars) {
							recordMultiHit(state, idx, "argument size");
							break;
						}
					}
				}
				if (bidiOrNullRe.test(value)) {
					recordMultiHit(state, state.firstActiveIdx, "control or bidi character");
					return;
				}
				if (pathKey.test(key) || (depth === 0 && (mutating || read))) paths.push(value);
				if (mcp && /^(?:action|operation|verb)$/.test(key) && mutation.test(value)) mutating = true;
				const ranMultiCmd = (baseExec || mcp) && (cmdKey.test(key) || (depth === 0 && baseExec));
				if (ranMultiCmd) {
					inspectCommandStringMulti(multi, value, state);
				}
				if (hasNamed) {
					const isCmdField = /^(?:command|cmd|script|shellcommand)$/.test(key);
					const isNamedCmd = cmdKey.test(key) || depth === 0;
					if (isNamedCmd) {
						for (const idx of namedMatches!) {
							if (idx >= state.bestDomainIdx) break;
							const d = multi.domains[idx]!;
							try {
								if (!ranMultiCmd) inspectCommandString(d, value, call, baseDir, baseIsSimple);
								if (isCmdField) inspectCommandString(d, `${nameTail} ${value}`, call, baseDir, baseIsSimple);
							} catch (err) {
								recordMultiHit(state, idx, err instanceof Error ? err.message : d.spec.refusal_fallback);
							}
						}
					}
				}
				return;
			}
			if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return;
			if (typeof value !== "object" || active.has(value)) {
				recordMultiHit(state, state.firstActiveIdx, "cyclic arguments");
				return;
			}
			const obj = value as object;
			active.add(obj);
			const isArr = Array.isArray(obj);
			const rawKeys = Object.keys(obj);
			const entries: Array<readonly [string, unknown]> = new Array(rawKeys.length);
			let allStrings = isArr;
			for (let idx = 0; idx < rawKeys.length; idx++) {
				const k = rawKeys[idx]!;
				const d = Object.getOwnPropertyDescriptor(obj, k);
				if (!d || "get" in d || "set" in d || !("value" in d)) {
					recordMultiHit(state, state.firstActiveIdx, "accessor property");
					return;
				}
				const val = d.value;
				if (allStrings && typeof val !== "string") allStrings = false;
				entries[idx] = [isArr ? k : normalize(k), val] as const;
			}
			if (!isArr) {
				let exe: unknown;
				let argv: unknown;
				let verb: unknown;
				let flags: unknown;
				for (let idx = 0; idx < entries.length; idx++) {
					const [ek, ev] = entries[idx]!;
					if (exe === undefined && ek === "executable") exe = ev;
					if (argv === undefined && (ek === "argv" || ek === "args" || ek === "arguments")) argv = ev;
					if (hasNamed) {
						if (verb === undefined && (ek === "action" || ek === "operation" || ek === "verb" || ek === "subcommand")) {
							verb = ev;
						}
						if (flags === undefined && (ek === "flags" || ek === "options")) flags = ev;
					}
				}
				if (typeof exe === "string" && Array.isArray(argv) && argv.every((v) => typeof v === "string")) {
					inspectWordsMulti(multi, [exe, ...argv], state, 0);
				}
				if (hasNamed) {
					const words = [nameTail];
					if (typeof verb === "string") words.push(verb);
					if (Array.isArray(flags) && flags.every((v) => typeof v === "string")) words.push(...flags);
					for (const idx of namedMatches!) {
						if (idx >= state.bestDomainIdx) break;
						const d = multi.domains[idx]!;
						try {
							inspectWords(d, words, call, baseDir, baseIsSimple, 0);
						} catch (err) {
							recordMultiHit(state, idx, err instanceof Error ? err.message : d.spec.refusal_fallback);
						}
					}
				}
			} else if (allStrings && ((baseExec || mcp) && (cmdKey.test(key) || (depth === 0 && baseExec)))) {
				const words = entries.map(([, v]) => v as string);
				inspectWordsMulti(multi, words, state, 0);
				if (hasNamed) {
					const prefixed = [nameTail, ...words];
					for (const idx of namedMatches!) {
						if (idx >= state.bestDomainIdx) break;
						const d = multi.domains[idx]!;
						try {
							inspectWords(d, prefixed, call, baseDir, baseIsSimple, 0);
						} catch (err) {
							recordMultiHit(state, idx, err instanceof Error ? err.message : d.spec.refusal_fallback);
						}
					}
				}
			} else if (allStrings && hasNamed && (cmdKey.test(key) || depth === 0)) {
				const words = entries.map(([, v]) => v as string);
				const prefixed = [nameTail, ...words];
				for (const idx of namedMatches!) {
					if (idx >= state.bestDomainIdx) break;
					const d = multi.domains[idx]!;
					try {
						inspectWords(d, words, call, baseDir, baseIsSimple, 0);
						inspectWords(d, prefixed, call, baseDir, baseIsSimple, 0);
					} catch (err) {
						recordMultiHit(state, idx, err instanceof Error ? err.message : d.spec.refusal_fallback);
					}
				}
			}
			for (let idx = 0; idx < entries.length; idx++) {
				const [k, v] = entries[idx]!;
				walk(v, isArr ? key : k, depth + 1);
			}
			active.delete(obj);
		};

		walk(call.args);
		if (mutating || read || mcp) {
			for (const p of paths) checkProtectedPathMulti(multi, p, state);
		}
	} catch (err) {
		if (err instanceof MultiEarlyBlock) {
			return {
				domain: domainNames[err.domainIdx]!,
				domainIndex: err.domainIdx,
				verdict: { verdict: "BLOCK", reason: err.reason },
			};
		}
		const fallbackDomain = multi.domains[state.firstActiveIdx]!;
		return {
			domain: fallbackDomain.domain,
			domainIndex: state.firstActiveIdx,
			verdict: {
				verdict: "BLOCK",
				reason: err instanceof Error ? err.message : fallbackDomain.spec.refusal_fallback,
			},
		};
	}

	if (state.bestDomainIdx < domainNames.length) {
		return {
			domain: domainNames[state.bestDomainIdx]!,
			domainIndex: state.bestDomainIdx,
			verdict: { verdict: "BLOCK", reason: state.bestReason },
		};
	}
	return null;
}
