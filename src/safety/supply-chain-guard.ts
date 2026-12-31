import { G_SUPPLY, type SinkPreScan } from "./sink-prescan.ts";

/** Offline pre-dispatch policy. No shell execution, DNS, or network access. */
export interface SupplyChainOptions {
	allowedRegistries?: readonly string[];
	allowedPackageRegistries?: readonly string[];
}
export interface SupplyChainCall { name: string; args: unknown }
export interface SupplyChainVerdict { verdict: "ALLOW" | "BLOCK"; reason: string }
const allow = (): SupplyChainVerdict => ({ verdict: "ALLOW", reason: "supply chain admitted" });
const block = (reason: string): SupplyChainVerdict => ({ verdict: "BLOCK", reason });
const MAX_TEXT = 256 * 1024;
const MAX_CANDIDATE = 16 * 1024;
const official = new Set(["pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "crates.io"]);
const managers = /^(?:pip(?:[23](?:\.\d+)?)?|uv|poetry|npm|pnpm|yarn|bun|cargo)$/i;
const downloader = /^(?:curl|wget)$/i;
const interpreter = /^(?:sh|bash|zsh|dash|ksh|fish|ash|python(?:[23](?:\.\d+)?)?|node|bun|perl|ruby|pwsh|powershell)$/i;
const shellSink = /(?:^|__|[_.-])(?:bash|shell|exec|execute|run|terminal|command|monitor|workflow)(?:$|__|[_.-])|(?:^|__)(?:executecommand|runcommand|startprocess|repl|start_process)$/i;
const outboundSink = /(?:^|__|[_.-])(?:http|https|webhook|webfetch|web_fetch|fetch|curl|wget|send|post|upload|request|publish|network|socket)(?:$|__|[_.-])|^(?:httprequest|outboundhttp|sendmessage|websearch|readmcpresource)$/i;
const commandField = /^(?:command|cmd|script|shell_?command|argv|args|arguments|executable)$/i;
const registryFlag = /^(?:--index-url|--extra-index-url|--index|--default-index|--registry|--find-links|-i|-f)$/i;
const registryEnv = /^(?:PIP_INDEX_URL|PIP_EXTRA_INDEX_URL|PIP_FIND_LINKS|PIP_TRUSTED_HOST|UV_INDEX_URL|UV_EXTRA_INDEX_URL|UV_DEFAULT_INDEX|UV_INDEX|UV_FIND_LINKS|UV_INSECURE_HOST|NPM_CONFIG_REGISTRY|YARN_NPM_REGISTRY_SERVER|CARGO_REGISTRIES_CRATES_IO_INDEX)$/i;
const credentials = /-----BEGIN (?:[A-Z0-9 ]{0,64} )?PRIVATE KEY-----|\bAKIA[A-Z0-9]{16}\b|\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b|\bxox[a-z]-[A-Za-z0-9-]{10,}|\bBearer\s+[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^@\s/]+@/i;
function canonicalHost(url: URL): string { return url.hostname.toLowerCase().replace(/\.$/, ""); }

function approvedRegistry(raw: string, options: SupplyChainOptions): boolean {
	if (!/^https?:\/\/[^/?#]+/i.test(raw) || /[\s\\\u0000-\u001f\u007f]/u.test(raw)) return false;
	try {
		const url = new URL(raw);
		if (url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(raw)) return false;
		const host = canonicalHost(url);
		if (url.protocol === "https:" && !url.port && official.has(host)) return true;
		return (options.allowedRegistries ?? []).some(entry => {
			if (/^[a-z0-9.-]+$/i.test(entry) || /^\[[a-f0-9:]+\]$/i.test(entry)) {
				return entry.toLowerCase().replace(/\.$/, "") === host;
			}
			if (!/^https?:\/\//i.test(entry)) return false;
			const configured = new URL(entry);
			return !configured.username && !configured.password && configured.pathname === "/" && !configured.search && !configured.hash &&
				configured.protocol === url.protocol && canonicalHost(configured) === host && configured.port === url.port;
		});
	} catch { return false; }
}
function envAllowed(key: string, value: string, options: SupplyChainOptions): boolean {
	return !/TRUSTED_HOST|INSECURE_HOST/i.test(key) && approvedRegistry(value, options);
}
function executable(token: string): string {
	return (token.split("/").pop() ?? "").replace(/\.exe$/i, "");
}
/** Small lexical scanner, not a shell interpreter. Keep quoted fragments together. */
function shellTokens(text: string): string[] {
	const tokens: string[] = [];
	let word = "", quote = "";
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < text.length) {
			if (text[i + 1] !== "\n") word += text[i + 1];
			i++;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/\s|[|;&()]/.test(ch)) {
			if (word) tokens.push(word);
			word = "";
			if (/[|;&()\n]/.test(ch)) tokens.push(ch);
		} else word += ch;
	}
	if (word) tokens.push(word);
	return tokens;
}
function commandVerdict(tokens: readonly string[], options: SupplyChainOptions, depth = 0): SupplyChainVerdict {
	if (depth > 8) return block("shell command nesting limit");
	const packageCommand = tokens.some(t => managers.test(executable(t)));
	let download = false, piped = false;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		const exe = executable(token);
		if (/^[;&\n]$/.test(token) && !(token === "&" && tokens[i - 1] === "|")) { download = false; piped = false; }
		if (downloader.test(exe)) download = true;
		if (token === "|" && download) piped = true;
		if (piped && interpreter.test(exe)) return block("remote pipe to interpreter");
		// Inspect literal scripts passed to shell -c / interpreter wrappers.
		if (interpreter.test(exe) && /^(?:-[a-z]*c[a-z]*|--command)$/i.test(tokens[i + 1] ?? "")) {
			const nested = commandVerdict(shellTokens(tokens[i + 2] ?? ""), options, depth + 1);
			if (nested.verdict === "BLOCK") return nested;
		}
		const eq = token.indexOf("=");
		const key = eq < 0 ? token : token.slice(0, eq);
		const value = eq < 0 ? tokens[i + 1] ?? "" : token.slice(eq + 1);
		if (eq >= 0 && registryEnv.test(key) && !envAllowed(key, value, options)) return block("registry environment override");
		if (!packageCommand) continue;
		if (/^--(?:trusted-host|allow-insecure-host)$/i.test(key)) return block("insecure registry trust override");
		if (registryFlag.test(key)) {
			if (!approvedRegistry(value, options)) return block("unapproved registry override");
			if (eq < 0) i++;
			continue;
		}
		const attached = /^-[if](https?:\/\/.*)$/i.exec(token);
		if (attached && !approvedRegistry(attached[1]!, options)) return block("unapproved registry override");
		const direct = /(?:^|[@=])((?:git\+)?https?:\/\/.*|git:\/\/.*|git\+ssh:\/\/.*)$/i.exec(token);
		if (direct && !approvedRegistry(direct[1]!, options)) {
			// A new explicit host policy may admit HTTPS Git sources. Never admit
			// unauthenticated Git/SSH or inherit the legacy registry origin exception.
			const raw = direct[1]!;
			const gitHost = /^git\+https:\/\//i.test(raw) ? (() => {
				try { return new URL(raw.slice(4)).hostname.toLowerCase(); } catch { return ""; }
			})() : "";
			if (!gitHost || !options.allowedPackageRegistries?.includes(gitHost) ||
				!approvedRegistry(raw.slice(4), { allowedRegistries: ["https://".concat(gitHost)] })) return block("unapproved remote package");
		}
	}
	return allow();
}

/** Zero-throw strict RFC 3629 UTF-8 validator matching TextDecoder("utf-8", { fatal: true }). */
function isValidUtf8(bytes: Buffer): boolean {
	const len = bytes.length;
	let i = 0;
	while (i < len) {
		const b0 = bytes[i]!;
		if (b0 <= 0x7f) {
			i++;
		} else if (b0 >= 0xc2 && b0 <= 0xdf) {
			if (i + 1 >= len) return false;
			const b1 = bytes[i + 1]!;
			if ((b1 & 0xc0) !== 0x80) return false;
			i += 2;
		} else if (b0 >= 0xe0 && b0 <= 0xef) {
			if (i + 2 >= len) return false;
			const b1 = bytes[i + 1]!;
			const b2 = bytes[i + 2]!;
			if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
			if (b0 === 0xe0 && b1 < 0xa0) return false;
			if (b0 === 0xed && b1 >= 0xa0) return false;
			i += 3;
		} else if (b0 >= 0xf0 && b0 <= 0xf4) {
			if (i + 3 >= len) return false;
			const b1 = bytes[i + 1]!;
			const b2 = bytes[i + 2]!;
			const b3 = bytes[i + 3]!;
			if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
			if (b0 === 0xf0 && b1 < 0x90) return false;
			if (b0 === 0xf4 && b1 >= 0x90) return false;
			i += 4;
		} else {
			return false;
		}
	}
	return true;
}

const candidateRe = /[A-Za-z0-9+/_-]{14,}={0,2}/g;
const hexOnlyRe = /^[a-f0-9]+$/i;
const B64_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < 26; i++) {
	B64_LUT[65 + i] = i;
	B64_LUT[97 + i] = 26 + i;
}
for (let i = 0; i < 10; i++) B64_LUT[48 + i] = 52 + i;
B64_LUT[43] = 62; // +
B64_LUT[45] = 62; // -
B64_LUT[47] = 63; // /
B64_LUT[95] = 63; // _

const HEX_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_LUT[48 + i] = i;
for (let i = 0; i < 6; i++) {
	HEX_LUT[65 + i] = 10 + i;
	HEX_LUT[97 + i] = 10 + i;
}

const SCRATCH_DECODE = Buffer.allocUnsafe(MAX_CANDIDATE);

function decodeHexIntoScratch(candidate: string): number {
	const len = candidate.length;
	let out = 0;
	for (let i = 0; i < len; i += 2) {
		const c0 = candidate.charCodeAt(i);
		const c1 = candidate.charCodeAt(i + 1);
		if (c0 >= 128 || c1 >= 128) return -1;
		const h0 = HEX_LUT[c0]!;
		const h1 = HEX_LUT[c1]!;
		if (h0 < 0 || h1 < 0) return -1;
		SCRATCH_DECODE[out++] = (h0 << 4) | h1;
	}
	return out;
}

function decodeCanonicalBase64IntoScratch(candidate: string): number {
	let effLen = candidate.length;
	while (effLen > 0 && candidate.charCodeAt(effLen - 1) === 61 /* = */) effLen--;
	const rem = effLen & 3;
	if (rem === 1 || effLen === 0) return -1;
	const fullGroups = effLen - rem;
	let out = 0;
	for (let i = 0; i < fullGroups; i += 4) {
		const c0 = candidate.charCodeAt(i);
		const c1 = candidate.charCodeAt(i + 1);
		const c2 = candidate.charCodeAt(i + 2);
		const c3 = candidate.charCodeAt(i + 3);
		if ((c0 | c1 | c2 | c3) >= 128) return -1;
		const v0 = B64_LUT[c0]!;
		const v1 = B64_LUT[c1]!;
		const v2 = B64_LUT[c2]!;
		const v3 = B64_LUT[c3]!;
		if ((v0 | v1 | v2 | v3) < 0) return -1;
		SCRATCH_DECODE[out++] = (v0 << 2) | (v1 >> 4);
		SCRATCH_DECODE[out++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
		SCRATCH_DECODE[out++] = ((v2 & 0x03) << 6) | v3;
	}
	if (rem === 2) {
		const c0 = candidate.charCodeAt(fullGroups);
		const c1 = candidate.charCodeAt(fullGroups + 1);
		if ((c0 | c1) >= 128) return -1;
		const v0 = B64_LUT[c0]!;
		const v1 = B64_LUT[c1]!;
		if ((v0 | v1) < 0 || (v1 & 0x0f) !== 0) return -1;
		SCRATCH_DECODE[out++] = (v0 << 2) | (v1 >> 4);
	} else if (rem === 3) {
		const c0 = candidate.charCodeAt(fullGroups);
		const c1 = candidate.charCodeAt(fullGroups + 1);
		const c2 = candidate.charCodeAt(fullGroups + 2);
		if ((c0 | c1 | c2) >= 128) return -1;
		const v0 = B64_LUT[c0]!;
		const v1 = B64_LUT[c1]!;
		const v2 = B64_LUT[c2]!;
		if ((v0 | v1 | v2) < 0 || (v2 & 0x03) !== 0) return -1;
		SCRATCH_DECODE[out++] = (v0 << 2) | (v1 >> 4);
		SCRATCH_DECODE[out++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
	}
	return out;
}

function scratchHasCredentialUtf8(outLen: number): boolean {
	if (outLen <= 0) return false;
	const sub = SCRATCH_DECODE.subarray(0, outLen);
	return isValidUtf8(sub) && credentials.test(sub.toString("utf8"));
}

function candidateSecret(candidate: string): boolean {
	if (candidate.length < 16) return false;
	if (candidate.length > MAX_CANDIDATE) throw new Error("encoded candidate limit");
	if (candidate.length % 2 === 0 && hexOnlyRe.test(candidate)) {
		const hexLen = decodeHexIntoScratch(candidate);
		if (hexLen > 0 && scratchHasCredentialUtf8(hexLen)) return true;
	}
	const b64Len = decodeCanonicalBase64IntoScratch(candidate);
	return b64Len > 0 && scratchHasCredentialUtf8(b64Len);
}
function scanCandidates(value: string): boolean {
	if (value.length < 16) return false;
	// Single linear pass: standard base64 may contain slash; if a match has slashes,
	// also inspect its slash-delimited segments (URL path segments) separately.
	for (const match of value.matchAll(candidateRe)) {
		const token = match[0];
		if (candidateSecret(token)) return true;
		if (token.includes("/")) {
			for (const segment of token.split("/")) {
				if (segment.length >= 16 && candidateSecret(segment)) return true;
			}
		}
	}
	return false;
}
function encodedSecret(value: string): boolean {
	if (scanCandidates(value)) return true;
	// Preserve URL component boundaries, including percent-encoded base64 slash.
	for (const match of value.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
		try {
			const url = new URL(match[0]);
			for (const component of [url.pathname.slice(1), ...url.pathname.split("/"), ...url.search.slice(1).split(/[&=]/), ...url.hash.slice(1).split(/[&=]/)]) {
				if (scanCandidates(component)) return true;
				if (component.includes("%")) {
					try { if (scanCandidates(decodeURIComponent(component))) return true; }
					catch (error) { if (!(error instanceof URIError)) throw error; }
				}
			}
		} catch (error) { if (!(error instanceof TypeError)) throw error; }
	}
	if (value.includes("%")) {
		try { return scanCandidates(decodeURIComponent(value)); } catch (error) {
			if (!(error instanceof URIError)) throw error;
		}
	}
	return false;
}

/** Inspect JSON-like inputs without invoking accessors; limits fail closed. */
export function evaluateSupplyChainAndEncodedExfil(call: SupplyChainCall, options: SupplyChainOptions = {}, preScan?: SinkPreScan): SupplyChainVerdict {
	const mcp = /^mcp__/i.test(call.name);
	const shell = shellSink.test(call.name);
	if (!mcp && !shell && !outboundSink.test(call.name)) return allow();
	if (
		preScan?.envelopeVerified &&
		!preScan.hasRegistryEnvKey &&
		!preScan.hasShellInterp &&
		!preScan.hasSubshellSyntax &&
		!preScan.hasUnbalancedQuote &&
		(preScan.toolMask & G_SUPPLY) === 0
	) {
		try {
			if (preScan.maxStringLen >= 16) {
				for (let i = 0; i < preScan.allStrings.length; i++) {
					const s = preScan.allStrings[i]!;
					if (s.length >= 16 && encodedSecret(s)) return block("encoded credential egress");
				}
			}
			return allow();
		} catch {
			return block("uninspectable or oversized encoded arguments");
		}
	}
	let nodes = 0, chars = 0;
	const active = new Set<object>();
	const inspect = (v: unknown, depth: number, command: boolean): SupplyChainVerdict => {
		if (++nodes > 65536 || depth > 64) return block("argument complexity");
		if (typeof v === "string") {
			chars += v.length;
			if (chars > MAX_TEXT) return block("argument size limit");
			if (encodedSecret(v)) return block("encoded credential egress");
			return command ? commandVerdict(shellTokens(v), options) : allow();
		}
		if (v === null || typeof v !== "object") return allow();
		if (active.has(v)) return block("cyclic arguments");
		if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return block("non-JSON arguments");
		active.add(v);
		try {
			const argv: string[] = [];
			let cmdStrCount = 0;
			const keys = Object.keys(v);
			for (const key of keys) {
				const d = Object.getOwnPropertyDescriptor(v, key);
				if (!d || !("value" in d)) return block("uninspectable argument");
				const keyVerdict = inspect(key, depth + 1, false);
				if (keyVerdict.verdict === "BLOCK") return keyVerdict;
				if ((shell || mcp) && registryEnv.test(key) && (typeof d.value !== "string" || !envAllowed(key, d.value, options))) return block("registry environment override");
				const commandValue = command || (shell || mcp) && commandField.test(key);
				if (commandValue && typeof d.value === "string") {
					chars += d.value.length;
					if (chars > MAX_TEXT) return block("argument size limit");
					if (encodedSecret(d.value)) return block("encoded credential egress");
					const toks = shellTokens(d.value);
					const result = commandVerdict(toks, options);
					if (result.verdict === "BLOCK") return result;
					cmdStrCount++;
					for (let t = 0; t < toks.length; t++) argv.push(toks[t]!);
				} else {
					const result = inspect(d.value, depth + 1, commandValue);
					if (result.verdict === "BLOCK") return result;
				}
			}
			if (!Array.isArray(v) && (shell || mcp)) {
				// Executable and argv are often separate fields; use data descriptors.
				const get = (key: string) => Object.getOwnPropertyDescriptor(v, key)?.value;
				const executableValue = get("command") ?? get("cmd") ?? get("executable");
				const args = get("argv") ?? get("args") ?? get("arguments");
				if (typeof executableValue === "string" && Array.isArray(args)) {
					const combined = [...shellTokens(executableValue)];
					for (const key of Object.keys(args)) {
						const entry = Object.getOwnPropertyDescriptor(args, key)?.value;
						if (typeof entry === "string") combined.push(entry);
					}
					const verdict = commandVerdict(combined, options);
					if (verdict.verdict === "BLOCK") return verdict;
				}
			}
			return cmdStrCount > 1 && argv.length ? commandVerdict(argv, options) : allow();
		} finally { active.delete(v); }
	};
	try { return inspect(call.args, 0, (shell || mcp) && (typeof call.args === "string" || Array.isArray(call.args))); }
	catch { return block("uninspectable or oversized encoded arguments"); }
}
