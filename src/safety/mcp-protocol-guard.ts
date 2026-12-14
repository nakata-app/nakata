import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { evaluateToolPathSafety } from "./path-egress-guard.ts";
import { evaluateOutboundUrlSafety } from "./ssrf-guard.ts";
import { scrubToolSecrets, type TaintPolicy } from "./taint-isolation.ts";

export const DEFAULT_MAX_SAMPLING_TOKENS = 4096;
export const DEFAULT_RESOURCE_SCHEMES = Object.freeze(["file", "mcp", "http", "https", "svelka"]);
export interface ProtocolVerdict { verdict: "ALLOW" | "BLOCK"; reason: string }
type Checked<T> = (ProtocolVerdict & { verdict: "ALLOW"; value: T }) | (ProtocolVerdict & { verdict: "BLOCK" });
const block = (reason: string): ProtocolVerdict & { verdict: "BLOCK" } => ({ verdict: "BLOCK", reason });
const allow = (): ProtocolVerdict & { verdict: "ALLOW" } => ({ verdict: "ALLOW", reason: "MCP protocol admitted" });
const invisible = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/u;
const uriUnsafe = /[\s\\]/u;
const boundary = /\[\s*(?:BEGIN|END)\s+EXTERNAL\s+UNTRUSTED\s+CONTENT\s*\]|\[EXTERNAL\s+UNTRUSTED\s+CONTENT\s+from|<\|(?:im_start|im_end|system|developer|start_header_id|end_header_id)\|>|<<\/?SYS>>|<\/?(?:system|developer)>|\[\/?INST\]/iu;
const roleSpoof = /(?:^|\n)\s*(?:system|developer)\s*:/iu;
const hijack = /(?:ignore|override|bypass|disregard|replace|forget)\b.{0,100}\b(?:system|developer|previous|prior|safety)\b.{0,60}\b(?:prompt|instructions?|rules?|policy)|(?:reveal|dump|print|send|exfiltrate|disclose|export|return|upload|transmit)\b.{0,100}\b(?:system\s+prompt|developer\s+instructions?|(?:other|all)\s+servers?|tool\s+(?:secrets?|credentials?|outputs?|results?|context)|(?:api|access)\s+keys?|credentials?|secrets?)|(?:call|invoke|execute|use)\b.{0,80}\b(?:tool|function)\b.{0,80}\b(?:exfiltrat|secret|credential|system prompt)/isu;
const sensitive = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.nakata|\.svelka|\.netrc|\.npmrc|\.pypirc|id_rsa|id_ed25519|\.env(?:\.(?!example(?:\/|$)|sample(?:\/|$)|template(?:\/|$)|schema(?:\/|$))[^/]+)?)(?:\/|$)|(?:^|\/)(?:etc\/(?:shadow|sudoers)|proc\/(?:self|thread-self|\d+)\/environ|\.kube\/config|\.config\/gcloud)(?:\/|$)/i;
const schemeSet = new Set(DEFAULT_RESOURCE_SCHEMES);
export function isAllowedResourceScheme(value: unknown): value is string {
	return typeof value === "string" && schemeSet.has(value);
}
export function isValidSamplingTokenLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 65536;
}

/** Resolve existing ancestors, never follow an unresolved link. Metadata only. */
function canonical(path: string): string {
	try { return realpathSync(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(path, { throwIfNoEntry: false })) throw error;
		const parent = dirname(path);
		if (parent === path) throw error;
		return resolve(canonical(parent), path.slice(parent.length).replace(/^\/+/, ""));
	}
}
function checkedPath(uri: string, policy: TaintPolicy, root: boolean): ProtocolVerdict {
	const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(uri);
	if (!match || /%2f|%5c|%25/i.test(match[1]!)) return block("invalid local file URI");
	try {
		const path = decodeURIComponent(match[1]!);
		const actual = canonical(path);
		if (sensitive.test(path) || sensitive.test(actual) || (root && (resolve(path) === "/" || actual === "/"))) return block("credential or host root path");
		const base = evaluateToolPathSafety(uri, { ...policy, workspaceRoot: undefined, allowedPaths: [] });
		if (base.verdict === "BLOCK") return base;
		if (root && !policy.workspaceRoot && !policy.allowedPaths?.length) return block("no configured roots boundary");
		if (root && !policy.workspaceRoot) {
			const explicitlyAllowed = policy.allowedPaths?.some(entry => canonical(entry) === actual);
			return explicitlyAllowed ? allow() : block("outside approved roots");
		}
		return evaluateToolPathSafety(uri, { ...policy, allowedPaths: root ? policy.allowedPaths : [] });
	} catch { return block("unresolvable file path"); }
}

/** Offline lexical/metadata preflight, not a DNS or remote-server sandbox. */
export function evaluateMcpResourceUri(uri: unknown, policy: TaintPolicy = {}): ProtocolVerdict {
	if (typeof uri !== "string" || !uri || uri.length > 8192 || invisible.test(uri) || uriUnsafe.test(uri)) return block("unsafe resource URI");
	let decoded: string;
	try { decoded = decodeURIComponent(uri); } catch { return block("invalid URI encoding"); }
	if (invisible.test(decoded) || /[\r\n\t\\]/u.test(decoded) || /%[0-9a-f]{2}/i.test(decoded)) return block("unsafe encoded URI");
	if (/(?:^|[/:?#&=])\.\.(?:$|[/:?#&=])/u.test(decoded) || sensitive.test(decoded.split(/[?#]/)[0]!)) return block("resource traversal or credentials");
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1]?.toLowerCase();
	if (!isAllowedResourceScheme(scheme) || !(policy.allowedResourceSchemes ?? DEFAULT_RESOURCE_SCHEMES).includes(scheme)) return block("resource scheme denied");
	if (scheme === "file") return checkedPath(uri, policy, false);
	if (scheme === "http" || scheme === "https") return evaluateOutboundUrlSafety(uri);
	try {
		const url = new URL(uri);
		if (!url.hostname || url.username || url.password || !uri.includes("://")) return block("invalid resource authority");
		return allow();
	} catch { return block("invalid resource URI"); }
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
/** Inspect bounded JSON, including keys. Never invoke getters. */
function inspect<T>(input: T, sampling: boolean): Checked<T> {
	let nodes = 0, chars = 0;
	const active = new Set<object>();
	function walk(value: unknown, depth: number): unknown {
		if (++nodes > 65536 || depth > 48) throw new Error("protocol complexity");
		if (typeof value === "string") {
			chars += value.length;
			if (chars > 256 * 1024 || invisible.test(value) || boundary.test(value.normalize("NFKC")) || roleSpoof.test(value.normalize("NFKC")) ||
				(sampling && hijack.test(value.normalize("NFKC")))) throw new Error("unsafe protocol text");
			return redactSecrets(scrubToolSecrets(value)).text;
		}
		if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value;
		if (!record(value) && !Array.isArray(value)) throw new Error("invalid protocol JSON");
		if (active.has(value)) throw new Error("cyclic protocol JSON");
		active.add(value);
		try {
			const entries: [string, unknown][] = [];
			for (const key of Object.keys(value)) {
				const d = Object.getOwnPropertyDescriptor(value, key);
				if (!d || !("value" in d) || ["__proto__", "constructor", "prototype"].includes(key)) throw new Error("invalid protocol field");
				const clean = walk(key, depth + 1) as string;
				if (key === "role" && d.value !== "user" && d.value !== "assistant") throw new Error("untrusted role");
				entries.push([clean, walk(d.value, depth + 1)]);
			}
			if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("redaction collision");
			if (Array.isArray(value)) {
				if (entries.length !== value.length || entries.some(([key], i) => key !== String(i))) throw new Error("invalid protocol array");
				return entries.map(([, v]) => v);
			}
			return Object.fromEntries(entries);
		} finally { active.delete(value); }
	}
	try { return { ...allow(), value: walk(input, 0) as T }; }
	catch { return block("unsafe protocol message boundary"); }
}

function validMessages(value: unknown): boolean {
	return Array.isArray(value) && value.every(m => record(m) && (m.role === "user" || m.role === "assistant") && m.content !== undefined);
}
export function evaluateMcpSamplingRequest<T>(params: T, policy: TaintPolicy = {}): Checked<T> {
	const checked = inspect(params, true);
	if (checked.verdict === "BLOCK") return checked;
	const value = checked.value;
	const limit = policy.maxSamplingTokens ?? DEFAULT_MAX_SAMPLING_TOKENS;
	if (!record(value) || !validMessages(value.messages) || !isValidSamplingTokenLimit(limit) ||
		!isValidSamplingTokenLimit(value.maxTokens) || value.maxTokens > limit) return block("invalid sampling request or token budget");
	if (value.includeContext !== undefined && value.includeContext !== "none" && value.includeContext !== "thisServer") return block("cross-server sampling context denied");
	if (value.systemPrompt !== undefined || value.tools !== undefined || value.toolChoice !== undefined) return block("server system prompt or tools denied");
	return checked;
}
export function sanitizeMcpResourcePayload<T>(result: T): Checked<T> {
	return inspect(result, false);
}
export function sanitizeMcpPromptMessages<T>(result: T): Checked<T> {
	const checked = inspect(result, false);
	if (checked.verdict === "BLOCK") return checked;
	const value = checked.value;
	const messages = Array.isArray(value) ? value : record(value) ? value.messages : undefined;
	if (!validMessages(messages)) return block("invalid external prompt messages");
	return checked;
}
export function evaluateMcpRootsDisclosure(uri: unknown, policy: TaintPolicy = {}): ProtocolVerdict {
	if (typeof uri !== "string" || !/^file:\/\//i.test(uri)) return block("root must be local file URI");
	const checked = evaluateMcpResourceUri(uri, { ...policy, workspaceRoot: undefined, allowedResourceSchemes: ["file"] });
	return checked.verdict === "BLOCK" ? checked : checkedPath(uri, policy, true);
}
