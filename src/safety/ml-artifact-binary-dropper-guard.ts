import { canSkipStandardCommandGuard, G_ML, K_ENV, type SinkPreScan } from "./sink-prescan.ts";

/** Offline lexical admission for ML artifacts, executable drops and command shadowing. */
export interface MlArtifactCall {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (s: string) => s.toLowerCase().replace(/[_\s.-]/g, "");
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable|code)$/;
const shellSink = /^(?:bash|sh|zsh|shell|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const critical = /^(?:sudo|su|ssh|gpg|git|security|svelka-lock|nakata-diff-tracker|argusd)$/;
const temp = /(?:^|[=\s])(?:\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)\/|\$\{?TMPDIR\}?\/)/;
const unsafeMl = /(?:\b(?:trust_remote_code|allow_pickle)\s*=\s*(?:True|true|1)\b|\b(?:weights_only|safe_mode)\s*=\s*(?:False|false|0)\b|(?:^|\s)--trust-remote-code(?:[=\s]|$)|\b(?:joblib\.load|(?:dill|cloudpickle)\.loads?)\s*\()/;
const exe = (s: string) => s.split("/").at(-1) ?? "";
function unsafePath(value: string): boolean {
	const parts = value.split(":");
	const inherited = parts.findIndex(p => /^\$\{?PATH\}?$/.test(p));
	return parts.slice(0, inherited < 0 ? parts.length : inherited).some(p => /^(?:\.\/?|\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)(?:\/|$)|\$\{?TMPDIR\}?(?:\/|$))/.test(p) || p === "");
}
function environment(key: string, value: unknown): void {
	if (/^BASH_FUNC_/i.test(key)) deny("shell function environment shadowing");
	if (key === "PATH" && typeof value === "string" && unsafePath(value)) deny("unsafe PATH precedence");
}
function inspect(raw: string, depth = 0): void {
	if (depth > 8) deny("command nesting limit");
	const segments: string[][] = [];
	let words: string[] = [], word = "", quote = "", started = false;
	const flush = () => { if (started) words.push(word); word = ""; started = false; };
	const end = () => { flush(); if (words.length) segments.push(words); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") { word += next; started = true; }
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') { quote = ch; started = true; }
		else if (/[;&|\n]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else { word += ch; started = true; }
	}
	end();
	let downloaded = false;
	let executable = false;
	for (const segment of segments) {
		let i = 0;
		while (i < segment.length) {
			const w = segment[i]!;
			const assignment = /^([A-Za-z_][\w%]*)=(.*)$/s.exec(w);
			if (assignment) { environment(assignment[1]!, assignment[2]); i++; }
			else if (/^(?:env|command|exec|nohup|time|sudo|builtin|export)$/.test(exe(w))) i++;
			else break;
		}
		const tool = exe(segment[i] ?? "");
		const args = segment.slice(i + 1);
		const joined = segment.slice(i).join(" ");
		if (tool === "alias" && args.some(a => critical.test(a.split("=")[0] ?? "") && a.includes("="))) deny("critical command alias");
		const fn = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*(?:\(\s*\)|\s*\{)/.exec(joined);
		if (fn && critical.test(fn[1]!)) deny("critical command function");
		if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool)) {
			const flag = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
			if (flag >= 0) inspect(args[flag + 1] ?? "", depth + 1);
		}
		if (!/^(?:echo|printf|grep|rg|cat|sed)$/.test(tool) && unsafeMl.test(joined)) deny("unsafe ML artifact execution");
		if (/^(?:curl|wget|base64|openssl|xxd|python(?:[23](?:\.\d+)?)?)$/.test(tool) && temp.test(joined.replace(/[<>]/g, " "))) downloaded = true;
		if (tool === "chmod" && args.some(a => /^(?:[ugoa]*\+x|0?[0-7]*[1357][0-7]{2}|0?[0-7]{2}[1357])$/.test(a)) && temp.test(joined)) executable = true;
		if (temp.test(segment[i] ?? "") || /^(?:bash|sh|zsh|dash|ksh|python(?:[23](?:\.\d+)?)?|node|bun)$/.test(tool) && args.some(a => temp.test(a))) executable = true;
	}
	if (downloaded && executable) deny("temporary executable artifact drop");
}
/** Bounded JSON traversal; no execution, network, filesystem, or approval bypass. */
export function evaluateMlArtifactDropperAndShadowSafety(call: MlArtifactCall, preScan?: SinkPreScan): Verdict {
	const kind = norm(call.name.split("__").at(-1) ?? "");
	const isShell = shellSink.test(kind);
	if (!isShell && !/^mcp__/i.test(call.name)) return { verdict: "ALLOW", reason: "not an execution sink" };
	if (canSkipStandardCommandGuard(preScan, G_ML, K_ENV)) {
		return { verdict: "ALLOW", reason: "ML artifact operation admitted" };
	}
	try {
		const active = new Set<object>();
		let count = 0, chars = 0;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(key) || depth === 0 && isShell) inspect(v);
				return;
			}
			if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") return;
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				if (key === "env" || key === "environment") environment(k, d!.value);
				return [norm(k), d!.value] as const;
			});
			const executable = entries.find(([k]) => k === "executable")?.[1];
			const argv = entries.find(([k]) => /^(?:argv|args|arguments)$/.test(k))?.[1];
			if (typeof executable === "string" && Array.isArray(argv) && argv.every(x => typeof x === "string")) inspect([executable, ...argv].join(" "));
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) inspect(entries.map(([, x]) => x).join(" "));
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		return { verdict: "ALLOW", reason: "ML artifact operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
