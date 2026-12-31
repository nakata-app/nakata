import { canSkipStandardCommandGuard, G_GIT, type SinkPreScan } from "./sink-prescan.ts";

export interface GitVcsCall {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
}
export interface GitVcsOptions {
	allowUntaintedGitForcePush?: boolean;
	tainted?: boolean;
	stagedSecrets?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (s: string) => s.toLowerCase().replace(/[_\s.-]/g, "");
const exe = (s: string) => (s.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const shell = /^(?:bash|sh|zsh|shell|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const gitEnv = /^(?:GIT_SSH_COMMAND|GIT_ASKPASS|GIT_SSH|GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/i;
const dangerousKey = /^(?:core\.(?:sshcommand|fsmonitor|pager|editor|askpass)|diff\..+\.textconv|filter\..+\.(?:clean|smudge|process))$/i;
const protectedRef = /^(?:refs\/heads\/)?(?:main|master|production|release(?:\/.*)?)$/i;
const remoteCommand = /^(?:clone|fetch|pull|push|ls-remote|submodule|remote)$/;
function config(key: string, value: string | undefined): void {
	if (value === undefined) return;
	if (dangerousKey.test(key) || /^alias\./i.test(key) && /^\s*!/.test(value) || /^credential(?:\..+)?\.helper$/i.test(key) && /^\s*(?:!|store(?:\s|$))/i.test(value)) deny("Git execution or credential configuration");
	if (/^protocol\.(?:ext|fd|file)\.allow$/i.test(key) && /^\s*always\s*$/i.test(value)) deny("Git unsafe transport policy");
}
function configPair(v: string): void {
	const at = v.indexOf("=");
	if (at >= 0) config(v.slice(0, at), v.slice(at + 1));
}
function remote(v: string): void {
	if (/(?:^|=)(?:ext|fd)::/i.test(v)) deny("Git unsafe remote transport");
	if (/(?:^|=)https?:\/\/[^/\s@]+:[^/\s@]*@/i.test(v)) deny("Git embedded remote credentials");
}
function inspect(words: readonly string[], permitForce: boolean, depth: number): void {
	if (depth > 8) deny("Git command nesting limit");
	let i = 0;
	const environment: string[] = [];
	while (i < words.length) {
		const w = words[i]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { environment.push(w.split("=", 1)[0]!); i++; }
		else if (/^(?:sudo|command|env|exec|nohup|time|nice|builtin)$/.test(exe(w))) i++;
		else break;
	}
	const tool = exe(words[i] ?? "");
	const args = words.slice(i + 1);
	if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool)) {
		const flag = args.findIndex(v => /^-[a-z]*c[a-z]*$/.test(v));
		if (flag >= 0) parse(args[flag + 1] ?? "", permitForce, depth + 1);
		return;
	}
	if (tool !== "git") return;
	if (environment.some(v => gitEnv.test(v))) deny("Git execution environment");
	let j = 0;
	while (j < args.length) {
		const v = args[j]!;
		if (v === "-c") { configPair(args[j + 1] ?? ""); j += 2; }
		else if (v.startsWith("-c") && v.length > 2 && !v.startsWith("--")) { configPair(v.slice(2)); j++; }
		else if (/^--config-env(?:=|$)/.test(v)) deny("Git indirect execution configuration");
		else if (/^(?:-C|--git-dir|--work-tree|--namespace|--super-prefix)$/.test(v)) j += 2;
		else if (v.startsWith("-")) j++;
		else break;
	}
	const sub = args[j] ?? "";
	const rest = args.slice(j + 1);
	if (sub === "config") {
		const positional = rest.filter(v => !v.startsWith("-"));
		if (!rest.some(v => /^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l|--unset(?:-all)?)$/.test(v))) {
			if (positional[0] === "set" || positional[0] === "add") positional.shift();
			config(positional[0] ?? "", positional[1]);
			if (rest.includes("--replace-all") || rest.includes("--add")) config(positional[0] ?? "", positional[1]);
		}
	}
	if (remoteCommand.test(sub)) {
		for (let k = 0; k < rest.length; k++) {
			const v = rest[k]!;
			remote(v);
			if (/^(?:--(?:upload-pack|receive-pack|exec)(?:=|$)|-u(?:$|[^-]))/.test(v)) deny("Git remote executable option");
			if (sub === "clone" && (v === "-c" || v === "--config")) configPair(rest[k + 1] ?? "");
			if (sub === "clone" && v.startsWith("--config=")) configPair(v.slice(9));
		}
		if (sub === "submodule" && rest.includes("add")) {
			const add = rest.slice(rest.indexOf("add") + 1);
			const end = add.indexOf("--");
			if (end >= 0 && add[end + 1]?.startsWith("-")) deny("Git submodule option boundary");
			for (let k = 0; k < add.length; k++) {
				const v = add[k]!;
				if (v === "-b" || v === "--branch" || v === "--name" || v === "--reference" || v === "--depth") { k++; continue; }
				if (/^(?:--force|-f|--quiet|-q|--progress|--recommend-shallow|--no-recommend-shallow|--branch=.+|--name=.+|--reference=.+|--depth=.+)$/.test(v)) continue;
				if (v.startsWith("-")) deny("Git submodule option boundary");
				break;
			}
		}
	}
	if (sub === "push") {
		const flags = rest.filter(v => v.startsWith("-"));
		const force = flags.some(v => /^(?:--force(?:-with-lease|-if-includes)?(?:=|$)|--mirror$|-[a-zA-Z]*f[a-zA-Z]*$)/.test(v));
		const refs = rest.filter(v => !v.startsWith("-")).slice(1);
		const risky = refs.some(v => {
			const dest = v.replace(/^\+/, "").split(":").at(-1) ?? "";
			return protectedRef.test(dest) && (force || v.startsWith("+") || v.startsWith(":") || flags.includes("--delete") || flags.includes("-d"));
		});
		if (!permitForce && (risky || flags.includes("--mirror") || force && (refs.length === 0 || flags.includes("--all") || refs.some(v => /[*]/.test(v))))) deny("Git protected ref mutation");
	}
	if (sub === "reflog" && rest[0] === "expire" && rest.includes("--all") && (rest.includes("--expire=now") || rest.some((v, k) => v === "--expire" && rest[k + 1] === "now"))) deny("Git history retention");
}
function parse(raw: string, permitForce: boolean, depth = 0): void {
	if (depth > 8) deny("Git command nesting limit");
	let words: string[] = [], word = "", quote = "", started = false;
	const flush = () => { if (started) words.push(word); word = ""; started = false; };
	const end = () => { flush(); inspect(words, permitForce, depth); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") { word += next; started = true; }
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') { quote = ch; started = true; }
		else if (/[;&|\n()]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else { word += ch; started = true; }
	}
	end();
}
/** Bounded lexical pre-dispatch admission. No filesystem, network or execution. */
export function evaluateGitVcsExtAndSubmoduleSafety(call: GitVcsCall, options: GitVcsOptions = {}, preScan?: SinkPreScan): Verdict {
	const kind = norm(call.name.split("__").at(-1) ?? "");
	const isShell = shell.test(kind);
	const isMcp = /^mcp__/i.test(call.name);
	if (!isShell && !isMcp) return { verdict: "ALLOW", reason: "not a Git command sink" };
	if (canSkipStandardCommandGuard(preScan, G_GIT, 0)) {
		return { verdict: "ALLOW", reason: "Git lexical operation admitted" };
	}
	const permitForce = options.allowUntaintedGitForcePush === true && !options.tainted && !options.stagedSecrets && !call.tainted;
	try {
		const active = new Set<object>();
		let count = 0, chars = 0;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("Git argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("Git argument size");
				if (commandField.test(key) || depth === 0 && isShell) parse(v, permitForce);
				return;
			}
			if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") return;
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("Git non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("Git unsafe argument");
				return [norm(k), d!.value] as const;
			});
			const executable = entries.find(([k]) => k === "executable")?.[1];
			const argv = entries.find(([k]) => /^(?:argv|args|arguments)$/.test(k))?.[1];
			const env = entries.find(([k]) => k === "env" || k === "environment")?.[1];
			if (typeof executable === "string" && Array.isArray(argv) && argv.every(x => typeof x === "string")) {
				if (exe(executable) === "git" && env && typeof env === "object" && Object.keys(env).some(k => gitEnv.test(k))) deny("Git execution environment");
				inspect([executable, ...argv], permitForce, 0);
			}
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) inspect(entries.map(([, x]) => x as string), permitForce, 0);
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		return { verdict: "ALLOW", reason: "Git lexical operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "Git uninspectable arguments" };
	}
}
