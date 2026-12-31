/** Deterministic lexical admission, not a shell interpreter or runtime sandbox. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_SIG_WASI, K_ENV, K_STRUCT, type SinkPreScan } from "./sink-prescan.ts";

export interface SignatureConfinementWasiCall {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (s: string) => s.toLowerCase().replace(/[_ .-]/g, "");
const exe = (s: string) => posix.basename(s).toLowerCase();
const tools = /^(?:cosign|apt-get|apt|apk|rpm|dnf|yum|docker|podman|nerdctl|crictl|ctr|firejail|sandbox-exec|wasmtime|wasmer|wazero)$/;
const shell = /^(?:bash|sh|zsh|dash|ksh|fish)$/;
const commandKey = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const execSink = /^(?:bash|sh|zsh|shell|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const container = /^(?:docker|podman|nerdctl|crictl|ctr)$/;
const wasi = /^(?:wasmtime|wasmer|wazero)$/;
const confinement = /^(?:(?:seccomp|apparmor)[=:]unconfined|label[=:]disable|no-new-privileges[=:]false)$/i;
const unsafeRoot = (path: string): boolean => {
	const host = path.split("::", 1)[0] ?? "";
	return !host || /[$~*?\x60\\]/.test(host) || host.split("/").includes("..") ||
		/^\/(?:etc|Users|home|root|private|proc|sys|dev)(?:\/|$)/i.test(posix.normalize(host)) || posix.normalize(host) === "/";
};
function inspect(words: readonly string[], depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length) {
		const word = words[i]!;
		if (/^DOCKER_CONTENT_TRUST=0$/i.test(word)) deny("signature verification disabled");
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || /^(?:env|sudo|command|exec|nohup|time|builtin|export|--|-i|--ignore-environment|-n)$/.test(exe(word))) { i++; continue; }
		break;
	}
	const tool = exe(words[i] ?? "");
	const args = words.slice(i + 1);
	const flag = (pattern: RegExp) => args.some(a => pattern.test(a));
	if (tool === "cosign" && args.some(a => /^verify(?:-attestation|-blob)?$/.test(a)) &&
		flag(/^--(?:insecure-ignore-tlog|insecure-ignore-sct|allow-insecure-registry)(?:=|$)/)) deny("signature verification disabled");
	if (/^(?:apt|apt-get)$/.test(tool) && flag(/^--(?:allow-unauthenticated|allow-insecure-repositories)(?:=|$)|(?:^|\[)trusted\s*=\s*yes(?:\]|$)/i)) deny("package signature verification disabled");
	if (tool === "apk" && args.includes("add") && flag(/^--allow-untrusted(?:=|$)/)) deny("package signature verification disabled");
	if (/^(?:rpm|dnf|yum)$/.test(tool) && flag(/^--(?:nosignature|nogpgcheck)(?:=|$)/)) deny("package signature verification disabled");
	if (container.test(tool)) {
		for (let j = 0; j < args.length; j++) {
			const a = args[j]!;
			if (a === "--security-opt" && confinement.test(args[j + 1] ?? "") ||
				a.startsWith("--security-opt=") && confinement.test(a.slice(15)) ||
				/^--no-new-privileges=false$/i.test(a)) deny("sandbox confinement disabled");
		}
	}
	if (tool === "firejail" && flag(/^--noprofile(?:=|$)/)) deny("sandbox confinement disabled");
	if (tool === "sandbox-exec" && args.some((a, j) => a === "-p" && /\(\s*allow\s+default(?:\s|\))/i.test(args[j + 1] ?? ""))) deny("sandbox confinement disabled");
	if (wasi.test(tool)) {
		for (let j = 0; j < args.length; j++) {
			const a = args[j]!;
			if ((a === "--dir" || a === "--mapdir") && unsafeRoot(args[j + 1] ?? "") ||
				/^--(?:dir|mapdir)=/.test(a) && unsafeRoot(a.slice(a.indexOf("=") + 1))) deny("unbounded WASI host preopen");
			if ((a === "--S" || a === "-S") && /^inherit-(?:network|env)(?:=|$)/i.test(args[j + 1] ?? "") ||
				/^(?:--S=|-S=?|--)inherit-(?:network|env)(?:=|$)/i.test(a)) deny("unbounded WASI host inheritance");
		}
	}
	if (shell.test(tool)) {
		const at = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) command(args[at + 1] ?? "", depth + 1);
	}
}
function command(raw: string, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "", started = false;
	const flush = () => { if (started) words.push(word); word = ""; started = false; };
	const end = () => { flush(); inspect(words, depth); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") { word += next; started = true; }
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') { quote = ch; started = true; }
		else if (/[;&|()\n]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else { word += ch; started = true; }
	}
	end();
}
export function evaluateSignatureConfinementAndWasiSafety(call: SignatureConfinementWasiCall, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const named = name.toLowerCase().split(/[_.]/).find(v => tools.test(v));
	const isExec = execSink.test(norm(name)) || named !== undefined;
	const allow = (): Verdict => ({ verdict: "ALLOW", reason: "signature and confinement operation admitted" });
	if (!isExec && !/^mcp__/i.test(call.name)) return allow();
	if (!named && canSkipStandardCommandGuard(preScan, G_SIG_WASI, K_ENV | K_STRUCT)) return allow();
	try {
		let nodes = 0, chars = 0;
		const active = new Set<object>();
		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) deny("argument size");
				if (commandKey.test(key) || depth === 0 && isExec) {
					command(value);
					if (named && /^(?:command|cmd|script|shellcommand)$/.test(key)) command(`${named} ${value}`);
				}
				if (named && container.test(named) && /^securityopts?$/.test(key) && confinement.test(value)) deny("sandbox confinement disabled");
				if (named && wasi.test(named) && /^(?:dir|dirs|preopen|preopens)$/.test(key) && unsafeRoot(value)) deny("unbounded WASI host preopen");
				return;
			}
			if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return;
			if (typeof value !== "object" || active.has(value)) deny("uninspectable arguments");
			const obj = value as object;
			active.add(obj);
			const entries = Object.keys(obj).map(k => {
				const d = Object.getOwnPropertyDescriptor(obj, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				if ((key === "env" || key === "environment") && k === "DOCKER_CONTENT_TRUST" && (d!.value === "0" || d!.value === 0)) deny("signature verification disabled");
				return [norm(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const argv = get("argv", "args", "arguments");
			const executable = get("executable");
			const strings = (array: unknown[]): string[] => Object.keys(array).map(k => {
				const d = Object.getOwnPropertyDescriptor(array, k);
				if (!d || !("value" in d) || typeof d.value !== "string") deny("invalid argv");
				return d!.value as string;
			});
			if (typeof executable === "string" && Array.isArray(argv)) inspect([executable, ...strings(argv)], 0);
			if (Array.isArray(obj) && (commandKey.test(key) || depth === 0 && isExec) && entries.every(([, v]) => typeof v === "string")) {
				const words = entries.map(([, v]) => v as string);
				inspect(words, 0);
				if (named) inspect([named, ...words], 0);
			}
			if (named && container.test(named) && (get("nonewprivileges") === false || get("nonewprivileges") === "false")) deny("sandbox confinement disabled");
			if (named && wasi.test(named) && [get("inheritnetwork"), get("inheritenv")].some(v => v === true || v === "true")) deny("unbounded WASI host inheritance");
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};
		walk(call.args);
		return allow();
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
