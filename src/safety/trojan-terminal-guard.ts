import { evaluateToolPathSafety } from "./path-egress-guard.ts";
import { G_TERMINAL, K_ENV, type SinkPreScan } from "./sink-prescan.ts";
import type { SinkCall, SinkVerdict } from "./taint-isolation.ts";

const bidiOrTag = /[\u061c\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u;
const denseSelectors = /[\u{e0100}-\u{e01ef}]{2,}/u;
const sink = /^(?:mcp__|write$|edit$|multiedit$|notebookedit$|bash$|shell$|exec$|executecommand$|runcommand$|monitor$|workflow$)/i;
const shell = /(?:^|__)(?:bash|shell|exec|execute|executecommand|runcommand|start_process|terminal|monitor|workflow)$/i;
const commandField = /^(?:command|cmd|script|shell_?command|argv|args)$/i;
const envField = /^(?:env|environment|envvars|environmentVariables)$/i;
const dangerous = /^(?:LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|BASH_ENV|ENV)$/;
const assignment = /(?:^|[\s;|&("'"])((?:LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|NODE_OPTIONS|PYTHONSTARTUP|PYTHONPATH|RUBYOPT|PERL5OPT|BASH_ENV|ENV))=(?:"([^"]*)"|'([^']*)'|([^\s;|&]*))/g;
const allow = (): SinkVerdict => ({ verdict: "ALLOW", reason: "terminal and environment admitted", provenance: [] });
const block = (reason: string): SinkVerdict => ({ verdict: "BLOCK", reason, provenance: [] });

function unsafeEnv(key: string, value: unknown, call: SinkCall): boolean {
	if (dangerous.test(key)) return true;
	if (key !== "NODE_OPTIONS" && key !== "PYTHONPATH") return false;
	if (typeof value !== "string") return true;
	if (key === "NODE_OPTIONS") return /(?:^|\s)(?:--(?:require|import|inspect(?:-brk|-port|-wait)?)(?:[=\s]|$)|-r(?:\s|=|[^\s])|--(?:loader|experimental-loader)(?:[=\s]|$))/.test(value.replace(/["']/g, ""));
	if (!call.workspaceRoot || /[$\x60~\\\r\n]/.test(value)) return true;
	return value.split(":").some(path => !path || evaluateToolPathSafety(path, { workspaceRoot: call.workspaceRoot, cwd: call.cwd ?? call.workspaceRoot }).verdict === "BLOCK");
}

/** Bounded inspection of the original argument envelope; no accessor evaluation. */
export function evaluateTrojanAndEnvSafety(call: SinkCall, preScan?: SinkPreScan): SinkVerdict {
	if (!sink.test(call.name)) return allow();
	if (
		preScan?.envelopeVerified &&
		!preScan.hasBidiOrControl &&
		!preScan.hasDenseSelectors &&
		!preScan.hasEnvAssign &&
		!preScan.hasShellInterp &&
		!preScan.hasSubshellSyntax &&
		(preScan.keyMask & K_ENV) === 0 &&
		(preScan.hintMask & G_TERMINAL) === 0 &&
		!preScan.hasRegistryEnvKey
	) {
		return allow();
	}
	let nodes = 0, chars = 0;
	const active = new Set<object>();
	const inspect = (value: unknown, depth: number, command = false, env = false): void => {
		if (++nodes > 65536 || depth > 64) throw new Error("argument complexity");
		if (typeof value === "string") {
			chars += value.length;
			if (chars > 256 * 1024) throw new Error("argument size");
			if (bidiOrTag.test(value) || denseSelectors.test(value)) throw new Error("unsafe Unicode control");
			if (command) {
				const text = value.replace(/\\\r?\n/g, "");
				for (const match of text.matchAll(assignment)) {
					if (unsafeEnv(match[1]!, match[2] ?? match[3] ?? match[4] ?? "", call)) throw new Error("unsafe runtime environment");
				}
			}
			return;
		}
		if (value === null || typeof value !== "object") return;
		if (active.has(value)) throw new Error("cyclic arguments");
		if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error("non JSON arguments");
		active.add(value);
		try {
			for (const key of Object.keys(value)) {
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				if (!descriptor || !("value" in descriptor)) throw new Error("unsafe argument descriptor");
				inspect(key, depth + 1);
				if (env && unsafeEnv(key, descriptor.value, call)) throw new Error("unsafe runtime environment");
				inspect(descriptor.value, depth + 1, command || ((shell.test(call.name) || call.name.startsWith("mcp__")) && commandField.test(key)), envField.test(key));
			}
		} finally { active.delete(value); }
	};
	try {
		inspect(call.args, 0, shell.test(call.name) && typeof call.args === "string");
		return allow();
	} catch { return block("unsafe Unicode, runtime environment or uninspectable arguments"); }
}

const UNSAFE_TERMINAL_CHAR = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

/** Linear terminal parser. Only numeric SGR is retained; unterminated control
 * strings are discarded through EOF. C1 forms are treated like ESC forms. */
export function sanitizeUntrustedTerminalOutput(text: string, preserveSgr = true): string {
	if (!text || !UNSAFE_TERMINAL_CHAR.test(text)) return text;
	const len = text.length;
	const out: string[] = [];
	let i = 0;
	while (i < len) {
		const safeStart = i;
		while (i < len) {
			const c = text.charCodeAt(i);
			if ((c >= 32 && c !== 127 && (c < 0x80 || c > 0x9f)) || c === 9 || c === 10) {
				i++;
			} else {
				break;
			}
		}
		if (i > safeStart) {
			out.push(text.slice(safeStart, i));
			if (i >= len) break;
		}

		const escStart = i;
		const c = text.charCodeAt(i++);
		let kind = c;
		if (c === 27) {
			if (i === len) break;
			const next = text.charCodeAt(i++);
			if (next >= 0x40 && next <= 0x5f) kind = next + 0x40;
			else {
				let end = next;
				while (end >= 0x20 && end <= 0x2f && i < len) end = text.charCodeAt(i++);
				continue;
			}
		}
		if (kind === 0x9b) {
			const params = i;
			let sgrParams = preserveSgr;
			while (i < len) {
				const ch = text.charCodeAt(i);
				if (ch < 0x20 || ch > 0x3f) break;
				if (sgrParams && (ch < 0x30 || ch > 0x3b)) sgrParams = false;
				i++;
			}
			if (i === len) break;
			const final = text.charCodeAt(i);
			if (final >= 0x40 && final <= 0x7e) {
				if (sgrParams && final === 0x6d) {
					out.push(c === 27 ? text.slice(escStart, i + 1) : `\x1b[${text.slice(params, i)}m`);
				}
				i++;
			}
			continue;
		}
		if (kind === 0x90 || kind === 0x98 || kind === 0x9d || kind === 0x9e || kind === 0x9f) {
			while (i < len) {
				const end = text.charCodeAt(i++);
				if (end === 0x9c || (kind === 0x9d && end === 7)) break;
				if (end === 27 && text.charCodeAt(i) === 92) { i++; break; }
			}
			continue;
		}
		if (kind >= 0x80 && kind <= 0x9f) continue;
		if (c === 13) continue;
		if ((c < 32 && c !== 9 && c !== 10) || c === 127) continue;
	}
	return out.join("");
}

/** Clean both keys and values before any terminal consumer sees the result. */
export function sanitizeTerminalValue<T>(value: T): T {
	if (typeof value === "string") return sanitizeUntrustedTerminalOutput(value) as T;
	if (Array.isArray(value)) return value.map(sanitizeTerminalValue) as T;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value).map(([key, v]) => [sanitizeUntrustedTerminalOutput(key, false), sanitizeTerminalValue(v)] as const);
		if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("terminal key collision");
		return Object.fromEntries(entries) as T;
	}
	return value;
}
