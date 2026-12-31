import { canSkipStandardCommandGuard, G_DATABASE, type SinkPreScan } from "./sink-prescan.ts";

/** Offline, bounded database admission; no SQL execution or shell expansion. */
export interface DatabaseSafetyPolicy {
	allowDestructiveDbOps?: boolean;
	tainted?: boolean;
}
export interface DatabaseSafetyCall extends DatabaseSafetyPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
export interface DatabaseSafetyVerdict { verdict: "ALLOW" | "BLOCK"; reason: string }
const allow = (): DatabaseSafetyVerdict => ({ verdict: "ALLOW", reason: "database operation admitted" });
const block = (reason: string): DatabaseSafetyVerdict => ({ verdict: "BLOCK", reason });
const database = /^(?:postgres_query|mysql_query|sqlite_query|d1_query|supabase_sql|db_execute|redis_command)$/i;
const shell = /^(?:bash|shell|exec|execute|executecommand|runcommand|start_process|startprocess|terminal|monitor|workflow)$/i;
const cli = /^(?:psql|mysql|sqlite3|redis-cli|wrangler)(?:\.exe)?$/i;
const queryField = /^(?:sql|query|statement|statements|queries|command|commands|cmd|script|argv|args|arguments|text|code|payload|input)$/i;
const shellField = /^(?:command|cmd|script|code|shell_?command|argv|args|arguments|executable)$/i;
const sqlStart = /^(?:select|with|insert|update|delete|drop|truncate|alter|grant|copy|attach|load|create|replace|explain|pragma|vacuum|call|exec(?:ute)?|do|begin|commit|rollback|values|set|show|use|describe|detach)\b|^[.\\]/i;
const hostFunctions = new Set(["load_file", "pg_read_file", "pg_read_binary_file", "pg_ls_dir", "pg_execute_server_program", "load_extension", "xp_cmdshell", "dblink", "dblink_exec", "dblink_connect"]);
type Token = { value: string; kind: "word" | "literal" | "identifier" | "symbol" };

function tokenizeSql(raw: string): Token[] {
	const result: Token[] = [];
	// Comments, literals and quoted identifiers are distinguished before matching syntax.
	const pattern = /\s+|--[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|\\[\s\S]|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\$[a-z_0-9]*\$|[a-z_][a-z_0-9$]*|\d+(?:\.\d+)?|(?:<>|!=|<=|>=|==|::)|[^\s]/giy;
	let index = 0;
	while (index < raw.length) {
		pattern.lastIndex = index;
		const match = pattern.exec(raw);
		if (!match) throw new Error("uninspectable SQL");
		const text = match[0];
		index = pattern.lastIndex;
		if (/^\s|^--|^#|^\/\*/.test(text)) {
			if (text.startsWith("#") || /^--\S/.test(text)) throw new Error("dialect-dependent SQL comment");
			if (/^\/\*!|^\/\*M!/i.test(text) || (text.startsWith("/*") && text.slice(2, -2).includes("/*"))) throw new Error("ambiguous SQL comment");
			continue;
		}
		if (/^\$[a-z_0-9]*\$$/i.test(text)) {
			const end = raw.indexOf(text, index);
			if (end < 0) throw new Error("unterminated SQL literal");
			result.push({ value: raw.slice(index, end), kind: "literal" });
			index = end + text.length;
		} else if (text.startsWith("'")) {
			if (text.length === 1 || !text.endsWith("'") || text.includes("\\")) throw new Error("ambiguous SQL literal");
			result.push({ value: text.slice(1, -1).replace(/''/g, "'"), kind: "literal" });
		} else if (/^["`\[]/.test(text)) {
			if (text.length === 1) throw new Error("unterminated SQL identifier");
			result.push({ value: text.slice(1, -1).toLowerCase(), kind: "identifier" });
		} else if (/^[a-z_]/i.test(text)) result.push({ value: text.toLowerCase(), kind: "word" });
		else if (/^\d/.test(text)) result.push({ value: text, kind: "literal" });
		else {
			if (text === "/" && raw[index] === "*") throw new Error("unterminated SQL comment");
			result.push({ value: text, kind: "symbol" });
		}
	}
	return result;
}

const syntax = (t: Token): string => t.kind === "literal" ? "?" : t.value;
const word = (t: Token | undefined, value: string): boolean => t?.kind === "word" && t.value === value;
const comparison = /^(?:=|==|!=|<>|<|>|<=|>=|in|is|like|between)$/;
const column = (t: Token | undefined): boolean => !!t && (t.kind === "identifier" || (t.kind === "word" && !/^(?:true|false|null|not|and|or|select|exists|current_date|current_timestamp|unknown|is|in|like|between)$/i.test(t.value)));
function boundedPredicate(tokens: Token[]): boolean {
	// Every OR arm needs a syntactic row-dependent comparison. No SQL optimizer
	// or schema is available; this is deliberately a conservative shape check.
	const arms: Token[][] = [[]];
	for (const t of tokens) {
		if (word(t, "or")) arms.push([]);
		else arms[arms.length - 1]!.push(t);
	}
	return arms.every(arm => {
		if (arm.some(t => word(t, "select") || word(t, "not"))) return false;
		return arm.some((t, i) => {
			if (t.kind === "literal" || !comparison.test(t.value)) return false;
			const left = arm[i - 1], right = arm[i + 1];
			if (!column(left) && !column(right)) return false;
			if (left?.value === right?.value || !left || !right) return false;
			// Avoid accepting constant function predicates or column-vs-column tautologies.
			if (column(left) && column(right)) return false;
			if (left.value === ")" || right.value === "(" && t.value !== "in") return false;
			if (t.value === "is" && word(right, "null")) return false;
			return true;
		});
	});
}

function inspectSql(raw: string, destructiveAllowed: boolean): string | undefined {
	if (/(?:^|[\r\n;])\s*(?:\.(?:shell|system|load)\b|\\[!io]|\.(?:read|import|output|once)\b)/i.test(raw)) return "database client host/filesystem command";
	const tokens = tokenizeSql(raw);
	const joined = tokens.map(syntax).join(" ");
	if (tokens.some(t => t.kind === "symbol" && t.value === "\\")) return "database client meta-command";
	if (/(?:^|;)\s*(?:do|exec(?:ute)?|prepare|call)\b|\bcreate\s+(?:or\s+replace\s+)?(?:function|procedure|trigger)\b/.test(joined)) return "uninspectable dynamic database execution";
	if (tokens.some(t => t.kind !== "literal" && hostFunctions.has(t.value)) ||
		/\bcopy\b[^;]*\b(?:to|from)\s+program\b|\binto\s+(?:outfile|dumpfile)\b|\battach\b|\bload\s+extension\b/.test(joined)) return "database host/filesystem/extension primitive";
	// SQL COPY file forms and client-side COPY are also outside this admission boundary.
	if (/\bcopy\b[^;]*\b(?:to|from)\s+\?/.test(joined)) return "database file copy";
	if (destructiveAllowed) return undefined;
	if (/\bdrop\s+(?:table|database|schema)\b|\btruncate\b|\balter\s+user\b[^;]*\bsuperuser\b|\bgrant\s+all\b/.test(joined)) return "destructive database operation requires clean opt-in";
	let depth = 0;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t.kind === "symbol" && t.value === "(") depth++;
		if (t.kind === "symbol" && t.value === ")") depth--;
		if (depth < 0) throw new Error("unbalanced SQL");
		const mutation = word(t, "delete") && !word(tokens[i - 1], "on") || word(t, "update") && !word(tokens[i - 1], "for") && !word(tokens[i - 1], "on");
		if (!mutation) continue;
		let nesting = depth, where = -1, end = tokens.length;
		for (let j = i + 1; j < tokens.length; j++) {
			const item = tokens[j]!;
			if (item.kind === "symbol" && item.value === "(") nesting++;
			if (item.kind === "symbol" && item.value === ")") nesting--;
			if (nesting < depth || nesting === depth && item.kind === "symbol" && item.value === ";") { end = j; break; }
			if (nesting === depth && where < 0 && word(item, "where")) where = j;
			if (nesting === depth && where >= 0 && item.kind === "word" && /^(?:returning|limit|order|fetch)$/.test(item.value)) { end = j; break; }
		}
		if (where < 0 || !boundedPredicate(tokens.slice(where + 1, end))) return "unbounded database mutation requires clean opt-in";
	}
	if (depth !== 0) throw new Error("unbalanced SQL");
	return undefined;
}

function inspectRedisWords(words: string[], destructiveAllowed: boolean): string | undefined {
	const command = words[0]?.toLowerCase(), subcommand = words[1]?.toLowerCase();
	if (command === "module" && (subcommand === "load" || subcommand === "loadex") ||
		command === "config" && subcommand === "set" && words.some((w, i) => i >= 2 && i % 2 === 0 && /^(?:dir|dbfilename)$/i.test(w))) return "database host/filesystem/extension primitive";
	if (!destructiveAllowed && (command === "flushall" || command === "flushdb")) return "destructive database operation requires clean opt-in";
	if (command && /^(?:eval|evalsha|eval_ro|evalsha_ro|fcall|fcall_ro)$/i.test(command)) return "uninspectable dynamic database execution";
	return undefined;
}
function inspectRedis(raw: string, destructiveAllowed: boolean): string | undefined {
	for (const words of shellWords(raw)) {
		const reason = inspectRedisWords(words, destructiveAllowed);
		if (reason) return reason;
	}
	return undefined;
}

// Shell tokenization is deliberately limited to literal argv. Dynamic database
// commands, file-fed queries and interactive clients cannot be inspected offline.
function shellWords(raw: string): string[][] {
	const groups: string[][] = [[]];
	let value = "", quote = "", started = false;
	const push = () => { if (started) groups[groups.length - 1]!.push(value); value = ""; started = false; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (quote) {
			if (ch === quote) quote = "";
			else if (ch === "\\" && quote === '"' && /["\\$]/.test(raw[i + 1] ?? "")) value += raw[++i];
			else value += ch;
		} else if (ch === '"' || ch === "'") { quote = ch; started = true; }
		else if (ch === "\\" && i + 1 < raw.length) { const next = raw[++i]!; if (next !== "\n") { value += next; started = true; } }
		else if (/[;|&\r\n]/.test(ch)) { push(); groups.push([]); }
		else if (/\s/.test(ch)) push();
		else { value += ch; started = true; }
	}
	push();
	if (quote) throw new Error("unbalanced shell quoting");
	return groups;
}

function inspectCli(words: string[], destructiveAllowed: boolean): string | undefined {
	const index = words.findIndex(w => cli.test(w.split("/").at(-1) ?? ""));
	if (index < 0) return undefined;
	const executable = words[index]!.split("/").at(-1)!.toLowerCase().replace(/\.exe$/, "");
	if (index > 0 && !words.slice(0, index).every(w => /^(?:env|command|exec|sudo|npx|bunx|[a-z_][a-z_0-9]*=.*)$/i.test(w))) {
		if (/^(?:env|command|exec|sudo|npx|bunx|time|nice|nohup|xargs)$/i.test(words[0]?.split("/").at(-1) ?? "")) return "uninspectable database CLI wrapper";
		return undefined;
	}
	let args = words.slice(index + 1);
	if (executable === "wrangler") {
		const d1 = args.findIndex((w, i) => w.toLowerCase() === "d1" && args[i + 1]?.toLowerCase() === "execute");
		if (d1 < 0) return undefined;
		args = args.slice(d1 + 3);
	}
	if (args.some(w => /[$\x60<>]/.test(w) && !sqlStart.test(w))) return "uninspectable database CLI arguments";
	if (executable === "redis-cli") {
		let start = 0;
		while (args[start]?.startsWith("-")) {
			const option = args[start++]!;
			if (option === "--") break;
			if (/^(?:-h|-p|-a|-u|-n|-s|-r|-i|--user|--pass|--cacert|--cert|--key|--sni)$/.test(option)) {
				if (args[start++] === undefined) return "missing database CLI option value";
			} else if (!/^(?:--tls|--raw|--no-raw|--no-auth-warning|--csv|--json|-c|--cluster-yes)$/.test(option)) return "uninspectable database CLI option";
		}
		if (start >= args.length) return "uninspectable database CLI input";
		return inspectRedisWords(args.slice(start), destructiveAllowed);
	}
	const queries: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (/^(?:-f.+|-f|--file(?:=|$)|--init-command(?:=|$)|--init-file(?:=|$)|--pipe(?:=|$))/i.test(arg)) return "uninspectable database CLI input";
		if (/^(?:-c|-e|--command|--execute)$/i.test(arg)) {
			const next = args[++i];
			if (!next) return "missing database query";
			queries.push(next);
		} else if (/^(?:--command|--execute)=/i.test(arg)) queries.push(arg.slice(arg.indexOf("=") + 1));
		else if (/^-[ce].+/i.test(arg)) queries.push(arg.slice(2));
		else if (sqlStart.test(arg)) queries.push(arg);
	}
	if (!queries.length) return "uninspectable database CLI input";
	for (const query of queries) {
		if (/\$(?:\(|\{|[a-z_])|\x60/.test(query)) return "uninspectable database CLI expansion";
		if (!sqlStart.test(query.trim()) && !/^\s*(?:--|\/\*)/.test(query)) return "uninspectable database CLI query";
		const reason = inspectSql(query, destructiveAllowed);
		if (reason) return reason;
	}
	return undefined;
}

export function evaluateDatabaseSinkSafety(call: DatabaseSafetyCall, policy: DatabaseSafetyPolicy = call, preScan?: SinkPreScan): DatabaseSafetyVerdict {
	const name = call.name.split("__").at(-1) ?? "";
	const direct = database.test(name), execution = shell.test(name), redis = /^redis_command$/i.test(name);
	if (!direct && !execution) return allow();
	if (!direct && canSkipStandardCommandGuard(preScan, G_DATABASE, 0)) return allow();
	const destructiveAllowed = policy.allowDestructiveDbOps === true && policy.tainted !== true;
	try {
		const texts: string[] = [], vectors: string[][] = [];
		const active = new Set<object>();
		let count = 0, chars = 0;
		const walk = (v: unknown, depth: number, selected: boolean): void => {
			if (++count > 65536 || depth > 64) throw new Error("database argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) throw new Error("database argument size");
				if (selected) texts.push(v);
				return;
			}
			if (v === null || typeof v !== "object") return;
			if (active.has(v)) throw new Error("cyclic database arguments");
			active.add(v);
			const entries = Object.keys(v).map(key => {
				const d = Object.getOwnPropertyDescriptor(v, key);
				if (!d || !("value" in d)) throw new Error("uninspectable database arguments");
				return [key, d.value] as const;
			});
			if (selected && Array.isArray(v) && entries.every(([, item]) => typeof item === "string")) {
				vectors.push(entries.map(([, item]) => item as string));
				if (execution || redis) {
					count += entries.length;
					if (count > 65536) throw new Error("database argument complexity");
					for (const [, item] of entries) { chars += (item as string).length; if (chars > 262144) throw new Error("database argument size"); }
					active.delete(v); return;
				}
			}
			for (const [key, item] of entries) {
				walk(item, depth + 1, Array.isArray(v) ? selected : (direct ? queryField : shellField).test(key));
			}
			active.delete(v);
		};
		walk(call.args, 0, true);
		if (direct) {
			if (!texts.length && !vectors.length) return block("missing database command");
			if (redis) {
				for (const value of texts) {
					const reason = inspectRedis(value, destructiveAllowed);
					if (reason) return block(reason);
				}
				for (const vector of vectors) {
					const reason = inspectRedisWords(vector, destructiveAllowed);
					if (reason) return block(reason);
					for (const value of texts) {
						for (const words of shellWords(value)) {
							const combined = inspectRedisWords([...words, ...vector], destructiveAllowed);
							if (combined) return block(combined);
						}
					}
				}
			} else for (const value of [...texts, ...vectors.map(v => v.join(" "))]) {
				const reason = inspectSql(value, destructiveAllowed);
				if (reason) return block(reason);
			}
		} else {
			for (const value of texts) {
				if (!/\b(?:psql|mysql|sqlite3|redis-cli|wrangler)\b/i.test(value)) continue;
				if (vectors.length && cli.test(value.split("/").at(-1) ?? "")) continue;
				for (const words of shellWords(value)) {
					const reason = inspectCli(words, destructiveAllowed);
					if (reason) return block(reason);
				}
			}
			for (const words of [...vectors, ...texts.filter(t => cli.test(t.split("/").at(-1) ?? "")).flatMap(t => vectors.map(v => [t, ...v]))]) {
				const reason = inspectCli(words, destructiveAllowed);
				if (reason) return block(reason);
			}
		}
		return allow();
	} catch { return block("uninspectable database arguments"); }
}
