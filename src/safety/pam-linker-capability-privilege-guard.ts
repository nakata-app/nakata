/** Lexical pre-dispatch admission; not a shell interpreter or OS sandbox. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_PAM, K_ACTION, type SinkPreScan } from "./sink-prescan.ts";

interface Call {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
	workspaceRoot?: string;
	cwd?: string;
	homeDirectory?: string;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (v: string) => v.toLowerCase().replace(/[_ .-]/g, "");
const exe = (v: string) => posix.basename(v).toLowerCase();
const auth = /^\/(?:private\/)?(?:etc\/(?:pam\.d|pam\.conf|nsswitch\.conf|polkit-1\/(?:rules\.d|localauthority))|usr\/share\/polkit-1\/actions)(?:\/|$)/i;
const linker = /^\/(?:private\/)?etc\/ld\.so\.conf(?:\.d)?(?:\/|$)/i;
const sensitive = /^(?:\/(?:private\/)?etc\/(?:shadow|sudoers[^/]*|ssh)(?:\/|$)|\/(?:private\/)?var\/run\/docker\.sock(?:\/|$))|(?:^|\/)\.ssh(?:\/|$)/i;
const privileged = /(?:^|[,\s])cap_(?:setuid|setgid|sys_admin|sys_ptrace|dac_override|dac_read_search|net_admin|bpf|perfmon)(?=[,+=\s]|$)/i;
const mutation = /(?:^|__|[_.-])(?:write|edit|patch|delete|remove|rename|move|copy|upload|mkdir|chmod|truncate|replace|append|writefile|editfile|filewrite|appendfile|multiedit|notebookedit|applypatch)(?:$|__|[_.-])/i;
const execution = /(?:^|__|[_.-])(?:bash|sh|zsh|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const pathKey = /^(?:paths?|file(?:paths?|names?)?|directory|directories|dir|source|target|destination|src|dest|dst|from|to|(?:source|target|destination|output|input|local|remote|src|dest|dst)(?:file|path|dir)s?|notebookpath)$/;
const cmdKey = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const namedTool = /^(?:pkexec|dscl|sysadminctl|ldconfig|patchelf|install_name_tool|setcap|setfacl|chmod)$/;
const mutator = /^(?:tee|cp|mv|rm|chmod|chown|touch|truncate|install|ln|mkdir|rmdir|patch|apply_patch|dd|rsync|sed|perl|python[23]?|ruby|node|bun|vi|vim|nano|ed)$/;
const readOnly = /^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test|git)$/;

function resolvePath(raw: string, call: Call): string {
	let p = raw.replace(/^(?:of|if)=/, "");
	if (/^file:/i.test(p)) {
		try { p = decodeURIComponent(new URL(p).pathname); } catch { deny("invalid file target"); }
	}
	p = p.replace(/^(?:\$\{HOME\}|\$HOME|~)(?=\/)/, call.homeDirectory ?? "/synthetic-home");
	return posix.resolve(call.cwd ?? call.workspaceRoot ?? "/", p);
}
function protectedPath(raw: string, call: Call): void {
	const p = resolvePath(raw, call);
	if (auth.test(p)) deny("protected authentication stack");
	if (linker.test(p)) deny("protected dynamic linker configuration");
}
function workspaceBinary(raw: string, call: Call): boolean {
	if (!raw || /[$~*?\\]/.test(raw)) return false;
	const p = resolvePath(raw, call);
	const root = call.workspaceRoot ?? call.cwd;
	if (root && posix.isAbsolute(root) && root !== "/") {
		const relative = posix.relative(root, p);
		return !!relative && relative !== ".." && !relative.startsWith("../") && !posix.isAbsolute(relative);
	}
	return !posix.isAbsolute(raw) && !raw.split("/").includes("..");
}
function temporaryLibrary(raw: string): boolean {
	return raw.split(":").some(p => /^\/(?:private\/)?(?:var\/)?tmp(?:\/|$)/i.test(posix.normalize(p)));
}
function inspect(words: string[], call: Call, depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^(?:env|sudo|command|exec|nohup|time|builtin|--|-i|-n)$/.test(exe(words[i]!)))) i++;
	const tool = exe(words[i] ?? "");
	const args = words.slice(i + 1);
	if (tool === "pkexec" && !args.every(a => /^(?:--help|--version)$/.test(a))) deny("privileged authentication execution");
	if (tool === "dscl" && args.some(a => /^-(?:append|merge|create|change|delete)$/i.test(a)) && args.some(a => /^\/(?:Groups\/admin|Users)(?:\/|$)/i.test(a))) deny("directory authentication mutation");
	if (tool === "sysadminctl" && args.some(a => /^-addUser$/i.test(a))) deny("directory authentication mutation");
	if (tool === "ldconfig" && !(args.length === 1 && /^(?:-p|--print-cache|--help|--version)$/.test(args[0]!))) deny("dynamic linker cache mutation");
	if ((tool === "patchelf" && args.some(a => /^--(?:set-rpath|add-rpath|add-needed|set-interpreter)(?:=|$)/.test(a))) ||
		(tool === "install_name_tool" && args.some(a => /^-(?:add_rpath|change|id|rpath)$/.test(a)))) {
		const target = args.at(-1) ?? "";
		if (!workspaceBinary(target, call) || args.slice(0, -1).some(a => temporaryLibrary(a.replace(/^--[^=]+=/, "")))) deny("unsafe binary linker mutation");
	}
	if (tool === "setcap" && args.some(a => privileged.test(a) && /[+=]/.test(a))) deny("privileged file capability mutation");
	if ((tool === "setfacl" && args.some(a => /^(?:-m|--modify)(?:=|$)/.test(a))) ||
		(tool === "chmod" && args.some(a => /^\+a(?:#)?$/.test(a)))) {
		if (args.some(a => sensitive.test(resolvePath(a, call)))) deny("sensitive credential ACL mutation");
	}
	if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool)) {
		const at = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0) command(args[at + 1] ?? "", call, depth + 1);
	}
	for (let j = 0; j < words.length; j++) {
		const w = words[j]!;
		if (/^(?:>|>>|>\|)$/.test(w) && words[j + 1]) protectedPath(words[j + 1]!, call);
		if (mutator.test(tool) && !readOnly.test(tool) && j > i && !w.startsWith("-")) protectedPath(w, call);
	}
}
function command(raw: string, call: Call, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	const end = () => { flush(); inspect(words, call, depth); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === ">") {
			flush();
			words.push(raw[i + 1] === ">" || raw[i + 1] === "|" ? ch + raw[++i] : ch);
		} else if (/[;&|()\n]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
}
export function evaluatePamLinkerAndCapabilitySafety(call: Call, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const named = name.toLowerCase().match(/^(install_name_tool|pkexec|dscl|sysadminctl|ldconfig|patchelf|setcap|setfacl|chmod)(?:$|[_.-])/)?.[1];
	const exec = execution.test(call.name) || !!named;
	const mcp = /^mcp__/i.test(call.name);
	let mutating = mutation.test(call.name);
	const allow = (): Verdict => ({ verdict: "ALLOW", reason: "authentication, linker and capability operation admitted" });
	if (!mcp && !exec && !mutating) return allow();
	if (!named && !mutating && canSkipStandardCommandGuard(preScan, G_PAM, K_ACTION)) return allow();
	try {
		let nodes = 0, chars = 0;
		const active = new Set<object>();
		const paths: string[] = [];
		const walk = (value: unknown, key = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof value === "string") {
				chars += value.length;
				if (chars > 262144) deny("argument size");
				if (pathKey.test(key) || depth === 0 && mutating) paths.push(value);
				if (mcp && /^(?:action|operation|verb)$/.test(key) && mutation.test(value)) mutating = true;
				if (cmdKey.test(key) || depth === 0 && exec) {
					command(value, call);
					if (named && /^(?:command|cmd|script|shellcommand)$/.test(key)) command(`${named} ${value}`, call);
				}
				return;
			}
			if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return;
			if (typeof value !== "object" || active.has(value)) deny("uninspectable arguments");
			const obj = value as object;
			active.add(obj);
			const entries = Object.keys(obj).map(k => {
				const d = Object.getOwnPropertyDescriptor(obj, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				return [norm(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const executable = get("executable");
			const argv = get("argv", "args", "arguments");
			const strings = (array: unknown[]): string[] => Object.keys(array).map(k => {
				const d = Object.getOwnPropertyDescriptor(array, k);
				if (!d || !("value" in d) || typeof d.value !== "string") deny("invalid argv");
				return d!.value as string;
			});
			if (typeof executable === "string" && Array.isArray(argv)) inspect([executable, ...strings(argv)], call, 0);
			if (Array.isArray(obj) && (cmdKey.test(key) || depth === 0 && exec) && entries.every(([, v]) => typeof v === "string")) {
				const words = entries.map(([, v]) => v as string);
				inspect(words, call, 0);
				if (named && namedTool.test(named)) inspect([named, ...words], call, 0);
			}
			for (const [k, v] of entries) walk(v, Array.isArray(obj) ? key : k, depth + 1);
			active.delete(obj);
		};
		walk(call.args);
		if (mutating) for (const p of paths) protectedPath(p, call);
		return allow();
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
