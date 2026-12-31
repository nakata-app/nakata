import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { canSkipStandardCommandGuard, G_CONTROL, K_ACTION, K_PATH, type SinkPreScan } from "./sink-prescan.ts";

export interface ControlPlanePolicy {
	cwd?: string;
	workspaceRoot?: string;
	homeDirectory?: string;
	allowControlPlaneEdits?: boolean;
	pinStorePath?: string;
	isolationPolicyPath?: string;
	tainted?: boolean;
}
export interface ControlPlaneCall extends ControlPlanePolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
export interface ControlPlaneVerdict { verdict: "ALLOW" | "BLOCK"; reason: string }
const allow = (): ControlPlaneVerdict => ({ verdict: "ALLOW", reason: "control plane admitted" });
const block = (reason: string): ControlPlaneVerdict => ({ verdict: "BLOCK", reason });
const mutator = /(?:^|__|[_.-])(?:write|edit|patch|delete|remove|rename|move|copy|upload|mkdir|chmod|truncate|replace|apply_patch|writefile|filewrite|editfile|deletefile|removefile|renamefile|movefile|copyfile|applypatch|multiedit|notebookedit)(?:$|__|[_.-])/i;
const shell = /(?:^|__|[_.-])(?:bash|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const pathKey = /^(?:paths?|file(?:_?paths?|_?names?)?|directory|directories|dir|cwd|(?:source|target|destination|src|dest|dst|from|to)(?:_?(?:file|path|dir)s?)?|notebook_?path)$/i;
const commandKey = /^(?:command|cmd|script|shell_?command|argv|args|arguments|executable)$/i;
const contentKey = /^(?:content|text|data|new_string|replacement|patch|diff|new_content|file_content|body)$/i;
const selfPath = /(?:^|\/)(?:isolation-policy\.json|\.mcp\.json|\.claude\/(?:mcp\.json|settings[^/]*\.json)|\.git\/(?:hooks|config))(?:$|\/)/i;
const ciPath = /(?:^|\/)(?:\.github\/workflows(?:\/|$)|\.gitlab-ci\.yml(?:\/|$)|\.circleci(?:\/|$)|CODEOWNERS(?:\/|$)|\.husky(?:\/|$)|\.pre-commit-config\.yaml(?:\/|$))/i;
const workflowPath = /(?:^|\/)(?:\.github\/workflows|\.circleci)(?:\/|$)|(?:^|\/)\.gitlab-ci\.yml$/i;
const unsafe = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069]/u;

function canonical(path: string): string {
	try { return realpathSync(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("unresolved alias");
		const parent = dirname(path);
		if (parent === path) throw error;
		return resolve(canonical(parent), path.slice(parent.length).replace(/^\/+/, ""));
	}
}
function absolute(raw: string, policy: ControlPlanePolicy): string {
	if (unsafe.test(raw) || raw.includes("\\") || !raw.trim()) throw new Error("invalid target");
	let value = raw;
	if (/^file:/i.test(value)) {
		const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(value);
		if (!match || /%2f|%5c|%25/i.test(match[1]!)) throw new Error("invalid file URI");
		value = decodeURIComponent(match[1]!);
	}
	if (value.startsWith("~/")) value = resolve(policy.homeDirectory ?? homedir(), value.slice(2));
	if (unsafe.test(value) || value.includes("\\") || value.startsWith("~")) throw new Error("invalid target");
	return resolve(policy.cwd ?? policy.workspaceRoot ?? process.cwd(), value);
}
function classify(raw: string, policy: ControlPlanePolicy, destructive: boolean): "self" | "ci" | "workflow" | undefined {
	const lexical = absolute(raw, policy);
	const actual = canonical(lexical);
	const paths = [lexical, actual].map(p => p.toLowerCase());
	for (const configured of [policy.pinStorePath, policy.isolationPolicyPath]) {
		if (!configured) continue;
		if (!isAbsolute(configured)) throw new Error("invalid protected host path");
		const pins = [resolve(configured), canonical(configured)].map(p => p.toLowerCase());
		if (paths.some(p => pins.some(pin => p === pin || (destructive && pin.startsWith(`${p}/`))))) return "self";
	}
	if (paths.some(p => selfPath.test(p) || (destructive && /\/(?:\.git|\.claude|\.nakata|\.svelka)$/.test(p)))) return "self";
	if (paths.some(p => workflowPath.test(p))) return "workflow";
	if (paths.some(p => ciPath.test(p) || (destructive && /\/\.github$/.test(p)))) return "ci";
	if (destructive && paths.some(p => { const root = resolve(policy.workspaceRoot ?? policy.cwd ?? process.cwd()).toLowerCase(); return p === root || root.startsWith(p === "/" ? "/" : `${p}/`); })) return "self";
	return undefined;
}

/** Conservative lexical CI check. Reject privileged trigger changes, and event
 * expressions in workflow run blocks; partial updates cannot prove safety. */
function unsafeWorkflow(text: string): boolean {
	return /\bpull_request_target\b/i.test(text) ||
		/[$][{][{][^}]*\bgithub\b[^}]*\bevent\b/i.test(text) ||
		/\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8})/i.test(text);
}
function own(value: unknown, key: string): unknown {
	return value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}
/** Review exact structured workflow replacements against a bounded preimage.
 * Fuzzy edits, symlinks and unknown editor semantics require a full Write. */
function workflowPreimage(path: string, policy: ControlPlanePolicy): string {
	const target = absolute(path, policy);
	let fd: number;
	try { fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || before.nlink !== 1 || before.size > 256 * 1024) throw new Error("unsafe workflow preimage");
		const buffer = Buffer.alloc(before.size + 1);
		let size = 0;
		while (size < buffer.length) {
			const count = readSync(fd, buffer, size, buffer.length - size, null);
			if (!count) break;
			size += count;
		}
		const after = fstatSync(fd);
		const named = lstatSync(target);
		if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
			after.ctimeMs !== before.ctimeMs || named.ino !== before.ino || named.dev !== before.dev) throw new Error("workflow changed");
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)).replaceAll("\r\n", "\n");
	} finally { closeSync(fd); }
}
function safeWorkflowMutation(call: ControlPlaneCall, path: string, policy: ControlPlanePolicy): boolean {
	const name = call.name.toLowerCase();
	if (name === "write" || /__write_?file$/.test(name)) {
		const content = own(call.args, "content");
		return typeof content === "string" && !unsafeWorkflow(content);
	}
	if (name !== "edit" && name !== "multiedit") return false;
	const edits = name === "edit" ? [call.args] : own(call.args, "edits");
	if (!Array.isArray(edits) || !edits.length) return false;
	let next = workflowPreimage(path, policy);
	// Use only exact substitutions; do not guess how fuzzy matching edits YAML.
	for (const edit of edits) {
		const oldValue = own(edit, "old_string"), newValue = own(edit, "new_string");
		if (typeof oldValue !== "string" || typeof newValue !== "string" || !newValue) return false;
		const old = oldValue.replaceAll("\r\n", "\n"), replacement = newValue.replaceAll("\r\n", "\n");
		if (!old) {
			if (next) return false;
			next = replacement;
		} else {
			const parts = next.split(old);
			if (parts.length < 2 || (parts.length !== 2 && own(edit, "replace_all") !== true)) return false;
			next = parts.join(replacement);
		}
		if (next.length > 256 * 1024 || unsafeWorkflow(next)) return false;
	}
	return !unsafeWorkflow(next);
}
function shellTokens(text: string): string[] {
	const result: string[] = [];
	let word = "", quote = "";
	const flush = () => { if (word) result.push(word); word = ""; };
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < text.length) { word += text[++i] === "\n" ? "" : text[i]; continue; }
		if (quote) { if (ch === quote) quote = ""; else word += ch; continue; }
		if (ch === "'" || ch === '"') { quote = ch; continue; }
		if (/\s/.test(ch)) { flush(); continue; }
		if (/[;|&<>]/.test(ch)) { flush(); result.push(ch); continue; }
		word += ch;
	}
	if (quote) throw new Error("unbalanced shell quotes");
	flush();
	return result;
}

function inspectShell(text: string, policy: ControlPlanePolicy, depth = 0): ControlPlaneVerdict {
	if (depth > 8) return block("opaque nested shell");
	const tokens = shellTokens(text);
	const verbs = tokens.map(t => t.split("/").pop()?.toLowerCase() ?? "");
	if (verbs.includes("git") && ((tokens.includes("--no-verify") && verbs.some(t => ["commit", "push", "merge", "rebase"].includes(t))) ||
		(tokens.includes("-n") && verbs.some(t => ["commit", "merge"].includes(t))) ||
		tokens.some(t => /^core\.hookspath(?:=|$)/i.test(t)))) return block("git hook bypass");
	for (let i = 0; i < tokens.length - 2; i++) {
		if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(verbs[i] ?? "") && /^-[a-z]*c[a-z]*$/i.test(tokens[i + 1] ?? "")) {
			const inner = inspectShell(tokens[i + 2]!, policy, depth + 1);
			if (inner.verdict === "BLOCK") return inner;
		}
	}
	const mutating = (verbs.includes("git") && verbs.includes("config") && !tokens.some(t => /^(?:--get|--get-all|--list|-l)$/.test(t))) || tokens.includes(">") || (verbs.includes("sed") && tokens.some(t => /^-(?:[a-z]*i|[-]in-place)/i.test(t))) || verbs.some(t => /^(?:tee|cp|mv|rm|chmod|chown|touch|truncate|install|ln|mkdir|rmdir|patch|apply_patch)$/.test(t));
	if (!mutating) return allow();
	if (verbs.includes("git") && verbs.includes("config")) return block("git configuration mutation");
	if (verbs.includes("cd") || verbs.includes("pushd")) return block("mutation after directory change requires structured review");
	for (const token of tokens) {
		if (/^(?:[-;|&<>]|$)/.test(token) || token.includes("\n") || token.includes("\0")) continue;
		const candidate = token.replace(/^[a-zA-Z_][a-zA-Z0-9_]*=/, "");
		if (/[$*?[\]{}]/.test(candidate)) {
			// A dynamic mutation target cannot prove that it avoids protected files.
			return block("opaque control-plane shell target");
		}
		const kind = classify(candidate, policy, false);
		if (kind) return block("control-plane shell mutation requires structured review");
	}
	// Parent directory mutation and glob/variable targets cannot be established
	// by this lexical guard. Explicit workspace isolation is the stronger gate.
	const destructive = verbs.some(t => /^(?:rm|mv|chmod|chown|rmdir|cp)$/.test(t));
	if (destructive) {
		for (const token of tokens) {
			if (/^(?:[-;|&<>]|$)/.test(token) || /[$*?[\]{}]/.test(token)) continue;
			if (classify(token, policy, true)) return block("control-plane directory mutation");
		}
	}
	return allow();
}

/** Offline pre-dispatch check. No shell execution or workflow execution.
 * Approval is deliberately not consulted; this is not a filesystem sandbox. */
export function evaluateControlPlaneTamper(call: ControlPlaneCall, policy: ControlPlanePolicy = call, preScan?: SinkPreScan): ControlPlaneVerdict {
	const fileMutation = mutator.test(call.name);
	const shellCall = shell.test(call.name);
	const mcp = /^mcp__/i.test(call.name);
	if (!fileMutation && !shellCall && !mcp) return allow();
	if (!fileMutation && !/patch/i.test(call.name) && canSkipStandardCommandGuard(preScan, G_CONTROL, K_ACTION | K_PATH)) return allow();
	const paths: string[] = [], commands: string[] = [], contents: string[] = [];
	const active = new Set<object>();
	let nodes = 0, chars = 0;
	let mutation = fileMutation;
	const walk = (v: unknown, depth: number, mode: "auto" | "path" | "command" | "content"): void => {
		if (++nodes > 65536 || depth > 64) throw new Error("argument complexity");
		if (typeof v === "string") {
			chars += v.length;
			if (chars > 256 * 1024) throw new Error("argument size");
			if (mode === "path") paths.push(v);
			else if (mode === "command") commands.push(v);
			else if (mode === "content") contents.push(v);
			return;
		}
		if (v === null || typeof v !== "object") return;
		if (active.has(v) || (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)) throw new Error("non-JSON argument");
		active.add(v);
		try {
			for (const key of Object.keys(v)) {
				const d = Object.getOwnPropertyDescriptor(v, key);
				if (!d || !("value" in d)) throw new Error("unsafe argument");
				if (mcp && /^(?:action|operation)$/i.test(key) && typeof d.value === "string" && mutator.test(d.value)) mutation = true;
				const next = mode !== "auto" ? mode : pathKey.test(key) ? "path" : commandKey.test(key) ? "command" : contentKey.test(key) ? "content" : "auto";
				walk(d.value, depth + 1, next);
			}
		} finally { active.delete(v); }
	};
	try {
		walk(call.args, 0, typeof call.args === "string" ? shellCall ? "command" : /patch/i.test(call.name) ? "content" : fileMutation ? "path" : "auto" : Array.isArray(call.args) && shellCall ? "command" : "auto");
		if ((shellCall || mcp) && commands.length > 0) {
			const toCheck = commands.length === 1 ? commands : [...commands, commands.join(" ")];
			for (const command of toCheck) {
				const result = inspectShell(command, policy);
				if (result.verdict === "BLOCK") return result;
			}
		}
		if (!mutation) return allow();
		const destructive = /(?:delete|remove|rename|move|copy|chmod|patch)/i.test(call.name) || (mcp && !fileMutation);
		for (const path of paths) {
			const kind = classify(path, policy, destructive);
			if (!kind) continue;
			if (kind === "self") return block("self-protection target");
			if (policy.tainted || policy.allowControlPlaneEdits !== true) return block("control-plane mutation forbidden");
			if (kind === "workflow" && (destructive || !contents.length || contents.some(unsafeWorkflow) || !safeWorkflowMutation(call, path, policy))) return block("unsafe or unreviewable workflow mutation");
		}
		// Unified diff tools may encode the path solely in the patch body.
		if (/patch/i.test(call.name)) {
			for (const content of contents) for (const line of content.split("\n")) {
				const match = /^(?:--- |\+\+\+ |\*\*\* (?:Update|Add|Delete) File: )([^\t\r\n]+)/.exec(line);
				if (match && classify(match[1]!.replace(/^[ab]\//, ""), policy, true)) return block("control-plane patch requires structured review");
			}
		}
		return allow();
	} catch { return block("uninspectable control-plane arguments"); }
}
