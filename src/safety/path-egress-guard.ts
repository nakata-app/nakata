import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ControlPlanePolicy } from "./control-plane-guard.ts";
import { K_CMD, K_PATH, K_URL, type SinkPreScan } from "./sink-prescan.ts";

export interface TaintPolicy extends ControlPlanePolicy {
	allowDestructiveCloudOps?: boolean;
	cwd?: string;
	workspaceRoot?: string;
	allowedPaths?: readonly string[];
	allowedRegistries?: readonly string[];
	homeDirectory?: string;
}
export interface PathVerdict { verdict: "ALLOW" | "BLOCK"; reason: string }
const allow = (): PathVerdict => ({ verdict: "ALLOW", reason: "path admitted" });
const block = (reason: string): PathVerdict => ({ verdict: "BLOCK", reason });
const unsafe = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const templates = new Set([".env.example", ".env.sample", ".env.template", ".env.schema"]);
function sensitive(path: string): boolean {
	const p = path.toLowerCase().split("/");
	return p.some((s, i) =>
		[".ssh", ".aws", ".gnupg", ".svelka", ".nakata", ".npmrc", ".pypirc", ".netrc", "id_rsa", "id_ed25519"].includes(s) ||
		s.endsWith(".pem") || s.endsWith(".key") ||
		(s === ".env" || (s.startsWith(".env.") && !templates.has(s))) ||
		(s === ".kube" && p[i + 1] === "config") ||
		(s === ".config" && p[i + 1] === "gcloud") ||
		(s === ".git" && ["credentials", "hooks"].includes(p[i + 1] ?? "")) ||
		(s === "etc" && ["shadow", "sudoers", "sudoers.d"].includes(p[i + 1] ?? "")));
}
function rawAbsolute(raw: string, cwd: string, home: string): string {
	if (typeof raw !== "string" || !raw.trim() || unsafe.test(raw)) throw new Error("invalid path");
	let p = raw;
	if (/^file:/i.test(p)) {
		const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(p);
		if (!match || /%2f|%5c|%25/i.test(match[1] ?? "")) throw new Error("invalid file URI");
		p = decodeURIComponent(match[1]!);
		if (p.split("/").some(part => part === ".." || part === ".")) throw new Error("file URI traversal");
	}
	if (unsafe.test(p) || p.includes("\\") || /^\s|\s$/.test(p) || p.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(p)) throw new Error("invalid path");
	if (p === "~") return home;
	if (p.startsWith("~/")) return `${home}/${p.slice(2)}`;
	if (p.startsWith("~")) throw new Error("unsupported home path");
	return isAbsolute(p) ? p : `${cwd}/${p}`;
}
/** Resolve existing components, including symlinks, even for new output files.
 * Dangling links, permission errors and loops fail closed. */
function canonical(absolute: string): string {
	if (!isAbsolute(absolute)) throw new Error("nonabsolute path");
	let current: string = sep;
	for (const component of absolute.split(sep)) {
		if (!component || component === ".") continue;
		if (component === "..") { current = dirname(current); continue; }
		const next = resolve(current, component);
		try { current = realpathSync(next); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			try { lstatSync(next); } catch (statError) {
				if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
				current = next;
				continue;
			}
			throw new Error("unresolvable existing path");
		}
	}
	return current;
}
function contained(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
/** Offline metadata-only preflight. Not an atomic filesystem sandbox. */
export function evaluateToolPathSafety(rawPath: string, options: TaintPolicy = {}): PathVerdict {
	try {
		const home = options.homeDirectory ?? homedir();
		const cwd = options.cwd ?? options.workspaceRoot ?? process.cwd();
		if (!isAbsolute(home) || !isAbsolute(cwd) || unsafe.test(home) || unsafe.test(cwd)) return block("invalid host path policy");
		const raw = rawAbsolute(rawPath, cwd, home);
		const lexical = resolve(raw);
		const lexicalSensitive = sensitive(raw) || sensitive(lexical);
		if (lexicalSensitive && !options.allowedPaths?.length) return block("sensitive credential path");
		const actual = canonical(raw);
		if (actual !== canonical(lexical)) return block("ambiguous symlink traversal");
		const approved = (options.allowedPaths ?? []).some(entry => {
			if (!isAbsolute(entry) || unsafe.test(entry)) return false;
			return canonical(rawAbsolute(entry, cwd, home)) === actual;
		});
		if (approved) return allow();
		if (lexicalSensitive || sensitive(actual)) return block("sensitive credential path");
		if (options.workspaceRoot !== undefined) {
			if (!isAbsolute(options.workspaceRoot)) return block("invalid workspace root");
			const root = resolve(rawAbsolute(options.workspaceRoot, cwd, home));
			const realRoot = realpathSync(root);
			if (!lstatSync(realRoot).isDirectory()) return block("invalid workspace root");
			if (!contained(root, lexical) || !contained(realRoot, actual)) return block("outside workspace boundary");
		}
		return allow();
	} catch { return block("invalid or unresolvable path"); }
}

const pathField = /^(?:paths?|file(?:_?paths?|_?names?)?|directory|directories|dir|cwd|work(?:ing)?_?dir(?:ectory)?|workspace_?root|local_?(?:file|path)|remote_?path|(?:source|target|destination|output|input|upload|download|src|dest|dst)_?(?:file|path|dir)(?:s)?|notebook_?path)$/i;
const genericPathField = /^(?:source|target|destination|src|dest|dst|from|to)$/i;
const shellField = /^(?:command|cmd|script|shell_?command)$/i;
const shellName = /(?:^|__|[_.-])(?:bash|shell|exec|execute|run_command|execute_command)(?:$|__|[_.-])|(?:^|__)(?:executecommand|runcommand|repl|monitor|workflow)$/i;
const fileName = /(?:^|__|[_.-])(?:read|write|edit|file|files|upload|download|copy|move|delete|remove|mkdir|glob|grep|ls|stat)(?:$|__|[_.-])|(?:^|__)(?:multiedit|notebookedit|readfile|writefile|uploadfile|downloadfile|credentialfileread|readcredential|readmcpresource|filewrite|fileupload)$/i;
const writeName = /(?:^|__|[_.-])(?:write|edit|upload|copy|move|delete|remove|mkdir)(?:$|__|[_.-])|(?:^|__)(?:multiedit|notebookedit|writefile|uploadfile|filewrite|fileupload)$/i;
export function isPathSink(name: string): boolean {
	return name.toLowerCase().startsWith("mcp__") || shellName.test(name) || fileName.test(name);
}
export function isPathWriteSink(name: string): boolean { return writeName.test(name); }
function looksPath(s: string): boolean {
	if (/^file:/i.test(s) || /^(?:\/|~(?:\/|$)|\.{1,2}(?:\/|$))/.test(s)) return true;
	if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return false;
	return sensitive(s) || (!/\s/.test(s) && s.includes("/"));
}
/** With workspace policy, opaque shell commands require a separate sandbox.
 * Only literal, read-only commands are admitted by this preflight. */
const MAYBE_PATH_HINT_RE = /[/.~]|file:/i;

function shellPaths(command: string, options: TaintPolicy): PathVerdict {
	if (unsafe.test(command)) return block("unsafe shell argument");
	if (options.workspaceRoot !== undefined) {
		if (!/^[a-z]+(?: +[A-Za-z0-9_./~+-]+)*$/.test(command)) return block("opaque shell command under workspace policy");
		const [verb, ...args] = command.split(/ +/);
		if (!["cat", "ls", "head", "tail", "wc", "stat", "pwd"].includes(verb ?? "") || args.some(arg => arg.startsWith("-"))) return block("opaque shell command under workspace policy");
		for (const arg of args.length ? args : ["."]) {
			const result = evaluateToolPathSafety(arg, options);
			if (result.verdict === "BLOCK") return result;
		}
		return allow();
	}
	if (!MAYBE_PATH_HINT_RE.test(command)) return allow();
	for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|[^\s;|&<>()]+/g)) {
		const value = (match[1] ?? match[2] ?? match[0]).replace(/^[^=]+=/, "");
		if (looksPath(value)) {
			const result = evaluateToolPathSafety(value, options);
			if (result.verdict === "BLOCK") return result;
		}
	}
	return allow();
}
/** Bounded recursive JSON argument inspection without invoking accessors. */
export function evaluateToolArgumentPaths(name: string, args: unknown, options: TaintPolicy = {}, preScan?: SinkPreScan): PathVerdict {
	if (!isPathSink(name)) return allow();
	const shell = shellName.test(name);
	const file = fileName.test(name);
	if (
		preScan?.envelopeVerified &&
		options.workspaceRoot === undefined &&
		!shell &&
		!file &&
		(preScan.keyMask & (K_CMD | K_PATH | K_URL)) === 0
	) {
		for (let i = 0; i < preScan.allStrings.length; i++) {
			const s = preScan.allStrings[i]!;
			if (looksPath(s)) {
				const result = evaluateToolPathSafety(s, options);
				if (result.verdict === "BLOCK") return result;
			}
		}
		return allow();
	}
	const active = new Set<object>();
	let nodes = 0, chars = 0;
	const walk = (v: unknown, depth: number, mode: "auto" | "path" | "shell"): PathVerdict => {
		if (++nodes > 65536 || depth > 64) return block("argument complexity");
		if (typeof v === "string") {
			chars += v.length;
			if (chars > 256 * 1024) return block("arguments too large");
			if (mode === "shell") return shellPaths(v, options);
			if (mode === "path" || looksPath(v)) return evaluateToolPathSafety(v, options);
			return allow();
		}
		if (v === null || typeof v !== "object") return mode === "auto" ? allow() : block("invalid path argument");
		if (active.has(v)) return block("cyclic arguments");
		if (mode !== "auto" && !Array.isArray(v)) return block("invalid path argument");
		if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return block("non-JSON arguments");
		active.add(v);
		try {
			for (const key of Object.keys(v)) {
				const d = Object.getOwnPropertyDescriptor(v, key);
				if (!d || !("value" in d)) return block("unsafe argument");
				if (looksPath(key)) {
					const keyVerdict = evaluateToolPathSafety(key, options);
					if (keyVerdict.verdict === "BLOCK") return keyVerdict;
				}
				const next = mode !== "auto" ? mode : pathField.test(key) || (file && genericPathField.test(key)) ? "path" : shellField.test(key) ? "shell" : "auto";
				const result = walk(d.value, depth + 1, next);
				if (result.verdict === "BLOCK") return result;
			}
			return allow();
		} finally { active.delete(v); }
	};
	try {
		if (options.workspaceRoot !== undefined && shell && typeof args !== "string" && (args === null || typeof args !== "object" || !Object.keys(args).some(key => shellField.test(key)))) return block("missing inspectable shell command");
		if (options.workspaceRoot !== undefined && /^(?:glob|grep|ls)$/i.test(name)) {
			const implicit = evaluateToolPathSafety(".", options);
			if (implicit.verdict === "BLOCK") return implicit;
		}
		return walk(args, 0, typeof args === "string" ? shell ? "shell" : file ? "path" : "auto" : "auto");
	} catch { return block("uninspectable path arguments"); }
}
