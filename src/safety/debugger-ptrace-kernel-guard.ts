import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_DEBUGGER, K_ACTION, K_PATH, K_URL, type SinkPreScan } from "./sink-prescan.ts";

/** Offline lexical admission: no process, filesystem or kernel inspection. */
export interface DebuggerPtraceKernelCall {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
	stagedSecrets?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (s: string) => s.toLowerCase().replace(/[_\s.-]/g, "");
const exe = (s: string) => (s.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
const shell = /^(?:bash|shell|sh|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const file = /^(?:read|readfile|readmultiplefiles|readtextfile|grep|rg|search|searchfiles|startsearch|glob|fileget|fileread|filegrep|resourcesread)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable|code)$/;
const pathField = /^(?:path|paths|filepath|filepaths|filename|filenames|file|files|directory|directories|dir|cwd|root|searchpath|target|uri|url|glob|filepattern)$/;
const hardTool = /^(?:gcore|dtrace|procdump|insmod|modprobe|rmmod|bpftrace|kextload|kextunload)$/;
const namedSink = /^(?:debuggerattach|attachdebugger|processattach|attachprocess|ptraceattach|ptrace|processmemoryread|readprocessmemory|dumpmemory|memorydump|dumpcore|coredump|savecore|processdump|gcore|dtrace|procdump|insmod|modprobe|rmmod|bpftrace|kextload|kextunload|loadkernelmodule|kernelmoduleload|unloadkernelmodule|kernelmoduleunload|loadbpfprogram|bpfprogramload|loadebpf|ebpfload|disablesip|sipdisable)$/;
const literal = /^(?:echo|printf|true|false|test)$/;
const dataReader = /^(?:cat|grep|rg|ls|head|tail|wc|stat|less|more|strings|sed|awk|cut|sort|find|readlink|file|xxd|od|hexdump)$/;
const processPath = /(?:^|\/)proc\/+(?:\d+|self|thread-self|pid|[^/\s]*[*?[\]{}][^/\s]*)(?:\/+task\/+[^/\s]+)?\/+(?:mem|environ|maps|pagemap|syscall|stack)(?=$|[\/\s"'?:;,)])/i;
const crashPath = /(?:^|\/)(?:cores\/+core(?:[.*][^/\s"']*)?|(?:private\/+)?var\/+crash\/+[^/\s"']*)(?=$|[\/\s"';,)])/i;
const inlineAttach = /\bptrace\s*\(\s*(?:(?:[A-Za-z_][\w]*\.)?PTRACE_ATTACH|PTRACE_SEIZE)\b/i;
const sensitivePathHint = /proc|core|crash/i;
const relevantDebuggerTools = /^(?:gcore|dtrace|procdump|insmod|modprobe|rmmod|bpftrace|kextload|kextunload|gdb|lldb|strace|ltrace|dtruss|bpftool|kmutil|csrutil|nvram|sysctl|bash|sh|zsh|dash|ksh|fish|python(?:[23](?:\.\d+)?)?|perl|ruby|node|bun|php|cat|grep|rg|ls|head|tail|wc|stat|less|more|strings|sed|awk|cut|sort|find|readlink|file|xxd|od|hexdump)$/;

function sensitivePath(s: string): boolean {
	const decoded = s.includes("%") ? s.replace(/%2f/gi, "/").replace(/%2e/gi, ".").replace(/%2a/gi, "*") : s;
	if (!sensitivePathHint.test(decoded)) return false;
	return processPath.test(decoded) || crashPath.test(decoded) || (() => {
		const normPath = posix.normalize(decoded);
		return normPath !== decoded && (processPath.test(normPath) || crashPath.test(normPath));
	})();
}
function inspect(words: readonly string[], depth: number): void {
	if (depth > 8) deny("command nesting");
	const first = words.findIndex(v => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(v) && !/^(?:sudo|command|env|exec|nohup|time|nice|timeout|stdbuf|xargs)$/.test(exe(v)));
	if (first < 0) return;
	if (literal.test(exe(words[first]!))) return;
	if (words.some(sensitivePath)) deny("protected process or crash path");
	for (let i = first; i < words.length; i++) {
		const tool = exe(words[i]!);
		if (!relevantDebuggerTools.test(tool)) continue;
		if (dataReader.test(tool)) return;
		const args = words.slice(i + 1);
		const joined = args.join(" ");
		if (hardTool.test(tool)) deny("debugger or kernel operation");
		if (tool === "gdb" && args.some(v => /^-(?:p(?:\d+)?|ex(?:=.*)?)$|^--pid(?:=|$)/.test(v)) &&
			(args.some(v => /^-p(?:\d+)?$|^--pid(?:=|$)/.test(v)) || /\b(?:attach|gcore|generate-core-file)\b/i.test(joined))) deny("debugger attach or core dump");
		if (tool === "lldb" && (args.some(v => /^-p(?:\d+)?$|^--attach-(?:pid|name)(?:=|$)/.test(v)) || /\bprocess\s+(?:attach|save-core)\b/i.test(joined))) deny("debugger attach or core dump");
		if (/^(?:strace|ltrace|dtruss)$/.test(tool) && args.some(v => /^-[a-z]*p(?:\d+)?$|^--(?:attach|pid)(?:=|$)/i.test(v))) deny("debugger attach");
		if (tool === "bpftool" && /\bprog(?:ram)?\s+load(?:all)?\b/i.test(joined) ||
			tool === "kmutil" && args.includes("load") ||
			tool === "csrutil" && args.includes("disable") ||
			tool === "nvram" && args.some(v => /^boot-args(?:=|$)/i.test(v)) ||
			tool === "sysctl" && /\bkernel\.yama\.ptrace_scope\s*=\s*0\b/.test(joined)) deny("kernel or platform protection mutation");
		if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool)) {
			const index = args.findIndex(v => /^-[a-z]*c[a-z]*$/.test(v));
			if (index >= 0) parse(args[index + 1] ?? "", depth + 1);
		}
		if (/^(?:python(?:[23](?:\.\d+)?)?|perl|ruby|node|bun|php)$/.test(tool) && inlineAttach.test(joined)) deny("inline ptrace attach");
		if (dataReader.test(tool)) return;
	}
}
function parse(raw: string, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	const end = () => { flush(); inspect(words, depth); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/[;&|\n()<>]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
	// Inspect command substitutions without executing or expanding them.
	for (const m of raw.matchAll(/\$\(([^()]*)\)|\x60([^\x60]*)\x60/g)) parse(m[1] ?? m[2] ?? "", depth + 1);
	if (inlineAttach.test(raw) && !literal.test(exe(raw.trim().split(/\s+/)[0] ?? ""))) deny("inline ptrace attach");
}
export function evaluateDebuggerPtraceAndKernelSafety(call: DebuggerPtraceKernelCall, preScan?: SinkPreScan): Verdict {
	const name = norm(call.name.split("__").at(-1) ?? "");
	const isShell = shell.test(name);
	const isFile = file.test(name);
	const mcp = /^mcp__/i.test(call.name);
	if (!isShell && !isFile && !mcp && !namedSink.test(name)) return { verdict: "ALLOW", reason: "not a debugger or kernel sink" };
	if (!isFile && !namedSink.test(name) && canSkipStandardCommandGuard(preScan, G_DEBUGGER, K_PATH | K_URL | K_ACTION)) {
		return { verdict: "ALLOW", reason: "debugger and kernel operation admitted" };
	}
	try {
		if (namedSink.test(name)) deny("debugger or kernel tool");
		const active = new Set<object>();
		let count = 0, chars = 0;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(key) || depth === 0 && isShell) parse(v);
				if (pathField.test(key) || depth === 0 && isFile) if (sensitivePath(v)) deny("protected process or crash path");
				if (/^(?:action|operation|method)$/.test(key) && namedSink.test(norm(v))) deny("debugger or kernel operation");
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
		return { verdict: "ALLOW", reason: "debugger and kernel operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable debugger and kernel arguments" };
	}
}
