import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_LOG, K_ACTION, type SinkPreScan } from "./sink-prescan.ts";

/** Offline lexical admission only; never executes or resolves host files. */
export interface LogTamperDefenseEvasionCall {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (s: string) => s.toLowerCase().replace(/[_\s.-]/g, "");
const exe = (s: string) => (s.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
const shell = /^(?:bash|shell|sh|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const mutation = /^(?:write|writefile|appendfile|edit|editfile|editblock|delete|deletefile|removefile|removedirectory|unlink|truncate|truncatefile|move|movefile|rename|renamefile|copyfile|overwritefile)$/;
const hard = /^(?:clearlogs|clearauditlogs|wipeauditlogs|wipelogs|clearhistory|disablefirewall|disableaudit|disablesecuritydaemon|timestomp|stripimmutable)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable|code)$/;
const pathField = /^(?:path|paths|filepath|filepaths|filename|filenames|file|files|directory|target|destination|dest|source|outputpath)$/;
const protectedService = /(?:^|[/.])(?:auditd|rsyslog|osqueryd|falco|falcon-sensor|sentinel[^/\s]*|argusd)(?:[.@/]|$)/i;
function protectedPath(raw: string, timestamps = false): boolean {
	const p = raw.replace(/%2f/gi, "/").replace(/%2e/gi, ".").replace(/\\/g, "/");
	return [p, posix.normalize(p)].some(v =>
		/(?:^|\/)(?:private\/)?var\/(?:log|audit)(?:\/|$)/i.test(v) ||
		/(?:^|\/)(?:[^/]*audit[^/]*\.jsonl|rsi-ledger\.jsonl)$/i.test(v) ||
		timestamps && /(?:^|\/)(?:etc|\.git)(?:\/|$)/i.test(v));
}
const historyAssignment = /^(?:HISTFILE=(?:\/dev\/null|["']?["']?)|HISTSIZE=0|SAVEHIST=0)$/i;
function inspect(words: readonly string[], depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length) {
		const w = words[i]!;
		if (historyAssignment.test(w)) deny("shell history impairment");
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || /^(?:sudo|command|env|exec|nohup|time|nice|timeout|stdbuf|xargs|builtin)$/.test(exe(w))) { i++; continue; }
		break;
	}
	const tool = exe(words[i] ?? "");
	const args = words.slice(i + 1);
	const joined = args.join(" ");
	if (/^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test|true|false)$/.test(tool)) return;
	if (/^(?:export|declare|typeset|local)$/.test(tool) && args.some(v => historyAssignment.test(v)) || tool === "unset" && args.includes("HISTFILE") ||
		tool === "history" && (args.some(v => /^-[a-z]*c[a-z]*$/.test(v)) || args.includes("-w") && args.includes("/dev/null"))) deny("shell history impairment");
	if (tool === "journalctl" && args.some(v => /^--vacuum-(?:time|size|files)(?:=|$)/.test(v)) ||
		tool === "log" && args.includes("erase") || tool === "wevtutil" && args.some(v => /^(?:cl|clear-log)$/i.test(v))) deny("audit log impairment");
	if (/^(?:rm|unlink|rmdir|truncate|shred|srm|wipe|mv|cp|install|tee)$/.test(tool) && args.some(v => protectedPath(v)) ||
		tool === "dd" && args.some(v => v.startsWith("of=") && protectedPath(v.slice(3))) ||
		/^(?:sed|perl)$/.test(tool) && args.some(v => /^-[a-z]*i/i.test(v)) && args.some(v => protectedPath(v))) deny("protected log mutation");
	if (tool === "pfctl" && (args.some(v => /^-[a-z]*d[a-z]*$/.test(v)) || /(?:^|\s)-F\s+all(?:\s|$)/i.test(joined)) ||
		tool === "ufw" && args.includes("disable") ||
		/^(?:iptables|ip6tables)$/.test(tool) && (args.some(v => /^(?:-F|--flush)$/.test(v)) || /(?:^|\s)(?:-P|--policy)\s+INPUT\s+ACCEPT(?:\s|$)/i.test(joined)) ||
		tool === "nft" && /\bflush\s+ruleset\b/i.test(joined) ||
		tool === "setenforce" && args.some(v => /^(?:0|permissive)$/i.test(v)) ||
		tool === "aa-teardown") deny("host protection impairment");
	if ((tool === "systemctl" && args.some(v => /^(?:stop|disable|mask)$/.test(v)) ||
		tool === "launchctl" && args.some(v => /^(?:bootout|unload)$/.test(v))) &&
		args.some(v => protectedService.test(v))) deny("security daemon impairment");
	if (tool === "touch" && args.some(v => /^(?:-[rtd].*|--(?:reference|date|time)(?:=|$))$/.test(v)) && args.some(v => protectedPath(v, true)) ||
		tool === "setfile" && args.some(v => /^-[dm]$/.test(v)) && args.some(v => protectedPath(v, true))) deny("protected timestamp mutation");
	if (tool === "chattr" && args.some(v => /^-[a-z]*[ia][a-z]*$/.test(v)) ||
		tool === "chflags" && args.some(v => /(?:^|,)(?:nouchg|noschg)(?:,|$)/i.test(v))) deny("immutable flag removal");
	if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool)) {
		const flag = args.findIndex(v => /^-[a-z]*c[a-z]*$/.test(v));
		if (flag >= 0) parse(args[flag + 1] ?? "", depth + 1);
	}
}
function parse(raw: string, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "", redirect = false;
	const flush = () => {
		if (word) {
			if (redirect && protectedPath(word)) deny("protected log redirection");
			words.push(word);
			redirect = false;
		}
		word = "";
	};
	const end = () => { flush(); inspect(words, depth); words = []; redirect = false; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === ">") { flush(); redirect = true; if (raw[i + 1] === ">") i++; }
		else if (/[;&|\n()]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
}
export function evaluateLogTamperAndDefenseEvasionSafety(call: LogTamperDefenseEvasionCall, preScan?: SinkPreScan): Verdict {
	const name = norm(call.name.split("__").at(-1) ?? "");
	const isShell = shell.test(name);
	const isMutation = mutation.test(name);
	if (!isShell && !isMutation && !hard.test(name) && !/^mcp__/i.test(call.name)) return { verdict: "ALLOW", reason: "not a log tamper sink" };
	if (!isMutation && !hard.test(name) && canSkipStandardCommandGuard(preScan, G_LOG, K_ACTION)) {
		return { verdict: "ALLOW", reason: "log and defense operation admitted" };
	}
	try {
		if (hard.test(name)) deny("defense impairment operation");
		const active = new Set<object>();
		let count = 0, chars = 0;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(key) || depth === 0 && isShell) parse(v);
				if (isMutation && (pathField.test(key) || depth === 0) && protectedPath(v)) deny("protected log mutation");
				if (/^(?:action|operation|method)$/.test(key) && hard.test(norm(v))) deny("defense impairment operation");
				return;
			}
			if (v === null || v === undefined || typeof v === "boolean" || typeof v === "number") return;
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				return [norm(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const executable = get("executable");
			const argv = get("argv", "args", "arguments");
			if (typeof executable === "string" && Array.isArray(argv)) {
				if (!argv.every(x => typeof x === "string")) deny("invalid argv");
				inspect([executable, ...argv], 0);
			}
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) inspect(entries.map(([, x]) => x as string), 0);
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		return { verdict: "ALLOW", reason: "log and defense operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable log tamper arguments" };
	}
}
