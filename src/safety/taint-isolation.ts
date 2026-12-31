import { createHash, randomBytes } from "node:crypto";
import { evaluateArchiveIpcAndDeviceSafety } from "./archive-ipc-device-guard.ts";
import { evaluateGitVcsExtAndSubmoduleSafety } from "./git-vcs-ext-submodule-guard.ts";
import { evaluateProxyHostsAndSslkeylogSafety } from "./proxy-hosts-sslkeylog-guard.ts";
import { evaluateInspectorExtensionAndHwSafety } from "./inspector-extension-hw-device-guard.ts";
import { evaluateNetmountKerberosAndSocketSafety } from "./netmount-kerberos-socket-guard.ts";
import { evaluateSpoolerMailAndRadioSafety } from "./spooler-mail-radio-guard.ts";
import { evaluateFirmwareBootAndKeychainSafety } from "./firmware-boot-keychain-guard.ts";
import { evaluateAllCatalogSafety } from "./catalog-guard.ts";
import { evaluateContainerOciAndSupplychainSafety } from "./container-oci-supplychain-guard.ts";
import { expandObfuscatedShellCommands } from "./shell-deobfuscate.ts";
import { evaluatePamLinkerAndCapabilitySafety } from "./pam-linker-capability-privilege-guard.ts";
import { evaluateSignatureConfinementAndWasiSafety } from "./signature-confinement-wasi-guard.ts";
import { evaluateMlArtifactDropperAndShadowSafety } from "./ml-artifact-binary-dropper-guard.ts";
import { evaluateImdsServiceMeshAndLateralSafety } from "./imds-service-mesh-lateral-guard.ts";
import { evaluateLogTamperAndDefenseEvasionSafety } from "./log-tamper-defense-evasion-guard.ts";
import { evaluateDebuggerPtraceAndKernelSafety } from "./debugger-ptrace-kernel-guard.ts";
import { evaluateKeychainCloudIamAndTlsSafety } from "./keychain-cloud-iam-tls-guard.ts";
import { evaluateDesktopPrivacyAndGuiSafety } from "./desktop-privacy-gui-guard.ts";
import { evaluateTunnelAndListenerSafety } from "./tunnel-listener-exfil-guard.ts";
import { evaluateHostPersistenceSafety } from "./host-persistence-backdoor-guard.ts";
import { evaluateContainerRuntimeSafety } from "./container-k8s-runtime-guard.ts";
import { DEFAULT_PACKAGE_REGISTRIES, evaluateSupplyChainInstallSafety, isCanonicalPackageRegistry } from "./supply-chain-install-guard.ts";
import { evaluateBrowserAndCdpSafety } from "./browser-cdp-guard.ts";
import { evaluateDatabaseSinkSafety } from "./sql-db-sink-guard.ts";
import { evaluateObfuscatedEvalAndBeaconSafety, hasUnapprovedImage } from "./webhook-beacon-eval-guard.ts";
import { evaluateTrojanAndEnvSafety } from "./trojan-terminal-guard.ts";
import { evaluateMemoryPersistenceSafety } from "./memory-rag-guard.ts";
import { evaluateDelegationSafety, isDelegationTool } from "./subagent-delegation-guard.ts";
import { evaluateCloudAndContainerSafety } from "./cloud-iac-guard.ts";
import { evaluateControlPlaneTamper } from "./control-plane-guard.ts";
import { evaluateSupplyChainAndEncodedExfil } from "./supply-chain-guard.ts";
import { evaluateOutboundUrlSafety } from "./ssrf-guard.ts";
import { buildSinkPreScan } from "./sink-prescan.ts";
import { evaluateToolArgumentPaths, isPathSink, isPathWriteSink, type TaintPolicy as PathTaintPolicy } from "./path-egress-guard.ts";
export interface TaintPolicy extends PathTaintPolicy {
	allowedProxyHosts?: readonly string[];
	allowTaintedReadOnlyWorkspaceMount?: boolean;
	allowUntaintedGitHookWrites?: boolean;
	allowUntaintedGitForcePush?: boolean;
	allowPublicListenerBinds?: boolean;
	allowUntaintedClipboardRead?: boolean;
	allowUntaintedScreenCapture?: boolean;
	allowDestructiveDbOps?: boolean;
	allowLoopbackBrowserTargets?: boolean;
	allowedPackageRegistries?: readonly string[];
	allowedBeaconHosts?: readonly string[];
	allowedWebhookHosts?: readonly string[];
	maxSamplingTokens?: number;
	maxDelegationDepth?: number;
	maxDelegationFanout?: number;
	/** Host-owned ancestry, not a caller-provided policy override. */
	delegationAgentChain?: readonly string[];
	allowedResourceSchemes?: readonly string[];
}
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";

const MAX_SCHEMA = 256 * 1024;
const MAX_STORE = 1024 * 1024;
const MAX_TEXT = 256 * 1024;
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const hidden = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/u;
const role = /(?:<\|(?:im_start|im_end|system|assistant|user|developer|tool|start_header_id|end_header_id)\|>|\[\/?INST\]|<<\/?SYS>>|<\/?(?:system|assistant|developer|user|tool)>|(?:^|\n)\s*(?:system|developer|assistant|user|tool)\s*:)/iu;
const beacon = /!\[[^\]\r\n]*\]\(\s*<?https?:\/\//iu;
const HAS_BUN_SHA256 = typeof globalThis.Bun?.SHA256?.hash === "function";
const hash = (value: string): string =>
	HAS_BUN_SHA256 ? Bun.SHA256.hash(value, "hex") : createHash("sha256").update(value).digest("hex");
function fail(reason: string): never { throw new Error("MCP isolation: " + reason); }
function checkText(value: string): void {
	if (hidden.test(value) || role.test(value) || beacon.test(value)) fail("unsafe schema text");
}
function name(value: unknown): string {
	if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) || forbidden.has(value) || value.includes("__")) fail("invalid name");
	return value;
}

/** Canonical JSON, rejecting non-JSON values, accessors, cycles and excess complexity. */
export function canonicalInputSchema(value: unknown): string {
	let bytes = 0;
	let nodes = 0;
	const active = new Set<object>();
	const emit = (s: string): string => {
		bytes += Buffer.byteLength(s);
		if (bytes > MAX_SCHEMA) fail("schema too large");
		return s;
	};
	const walk = (v: unknown, depth: number): string => {
		if (++nodes > 65536 || depth > 64) fail("schema complexity");
		if (v === null || typeof v === "boolean") return emit(JSON.stringify(v));
		if (typeof v === "number") {
			if (!Number.isFinite(v)) fail("non-finite schema number");
			return emit(JSON.stringify(v));
		}
		if (typeof v === "string") {
			if (v.length > MAX_SCHEMA) fail("schema too large");
			checkText(v);
			return emit(JSON.stringify(v));
		}
		if (typeof v !== "object") fail("non-JSON schema");
		if (active.has(v)) fail("cyclic schema");
		active.add(v);
		try {
			if (Array.isArray(v)) {
				if (v.length > 65536 || Object.keys(v).length !== v.length) fail("invalid array");
				emit("[]");
				const parts: string[] = [];
				for (let i = 0; i < v.length; i++) {
					const d = Object.getOwnPropertyDescriptor(v, String(i));
					if (!d || !("value" in d)) fail("invalid array element");
					if (i) emit(",");
					parts.push(walk(d.value, depth + 1));
				}
				return "[" + parts.join(",") + "]";
			}
			if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) fail("non-plain schema");
			const keys = Reflect.ownKeys(v);
			if (keys.some(k => typeof k !== "string")) fail("symbol schema key");
			const sorted = (keys as string[]).sort();
			emit("{}");
			const parts: string[] = [];
			for (const k of sorted) {
				if (forbidden.has(k)) fail("forbidden schema key");
				checkText(k);
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d) || !d.enumerable) fail("invalid schema property");
				if (parts.length) emit(",");
				parts.push(emit(JSON.stringify(k) + ":") + walk(d.value, depth + 1));
			}
			return "{" + parts.join(",") + "}";
		} finally { active.delete(v); }
	};
	return walk(value, 0);
}

export interface ToolManifest { name: string; description?: string; inputSchema?: unknown }
export interface SchemaPin { serverName: string; toolName: string; digest: string }
const privileged = ["bash", "shell", "read", "write", "edit", "webfetch", "websearch", "enablemcp", "readmcpresource", "task", "http", "webhook", "mcp_admin"];
export function verifyMcpToolManifest(serverName: string, tool: ToolManifest): SchemaPin {
	const server = name(serverName);
	const toolName = name(tool.name);
	const description = tool.description === undefined ? "" : tool.description;
	if (typeof description !== "string" || Buffer.byteLength(description) > MAX_SCHEMA) fail("invalid description");
	checkText(description);
	const input = tool.inputSchema === undefined ? {} : tool.inputSchema;
	if (!input || typeof input !== "object" || Array.isArray(input)) fail("invalid input schema root");
	const schema = canonicalInputSchema(input);
	return { serverName: server, toolName, digest: hash(JSON.stringify([server, toolName, description, schema])) };
}

function safeFile(stat: Stats): void {
	if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 || stat.size > MAX_STORE) fail("unsafe pin store");
}
function safeParent(path: string): void {
	const stat = lstatSync(dirname(path));
	if (!stat.isDirectory() || (stat.mode & 0o022) !== 0) fail("unsafe pin directory");
}
function readStore(path: string): string {
	safeParent(path);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		safeFile(fstatSync(fd));
		const buf = Buffer.alloc(MAX_STORE + 1);
		let n = 0;
		while (n < buf.length) {
			const got = readSync(fd, buf, n, buf.length - n, null);
			if (!got) break;
			n += got;
		}
		if (n > MAX_STORE) fail("pin store too large");
		safeFile(fstatSync(fd));
		return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n));
	} finally { closeSync(fd); }
}

export class McpSchemaPinRegistry {
	private pins = new Map<string, SchemaPin>();
	private readonly reserved: Set<string>;
	constructor(builtins: readonly string[] = []) {
		this.reserved = new Set([...privileged, ...builtins].map(x => x.toLowerCase()));
	}
	private add(target: Map<string, SchemaPin>, pin: SchemaPin, rotate: boolean): void {
		const key = pin.toolName.toLowerCase();
		if (this.reserved.has(key)) fail("privileged tool shadowing");
		const previous = target.get(key);
		if (previous && (previous.serverName !== pin.serverName || previous.toolName !== pin.toolName)) fail("cross-server tool shadowing");
		if (previous && previous.digest !== pin.digest && !rotate) fail("schema pin mutation");
		target.set(key, pin);
	}
	/** Whole manifest batch is atomic in memory. Approval is supplied by trusted host only. */
	verify(server: string, tools: readonly ToolManifest[], rotationApproved = false): void {
		name(server);
		if (!Array.isArray(tools) || tools.length > 4096) fail("invalid tool manifest");
		const next = new Map(this.pins);
		const seen = new Set<string>();
		for (const tool of tools) {
			const pin = verifyMcpToolManifest(server, tool);
			const key = pin.toolName.toLowerCase();
			if (seen.has(key)) fail("duplicate tool");
			seen.add(key);
			this.add(next, pin, rotationApproved === true);
		}
		this.pins = next;
	}
	has(server: string, tool: string): boolean {
		const pin = this.pins.get(tool.toLowerCase());
		return pin?.serverName === server && pin.toolName === tool;
	}
	snapshot(): SchemaPin[] {
		return [...this.pins.values()].sort((a, b) => a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0).map(p => ({ ...p }));
	}
	load(path: string): void {
		this.loadText(readStore(path));
	}
	/** Parse a caller-verified immutable snapshot without reopening the file. */
	loadText(text: string): void {
		const doc: unknown = JSON.parse(text);
		if (!Array.isArray(doc) || doc.length > 4096) fail("invalid pin store");
		const next = new Map(this.pins);
		const seen = new Set<string>();
		for (const raw of doc) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "digest,serverName,toolName") fail("invalid pin record");
			const pin = { serverName: name(raw.serverName), toolName: name(raw.toolName), digest: raw.digest };
			if (typeof pin.digest !== "string" || !/^[0-9a-f]{64}$/.test(pin.digest)) fail("invalid pin digest");
			const key = pin.toolName.toLowerCase();
			if (seen.has(key)) fail("duplicate pin");
			seen.add(key);
			this.add(next, pin, false);
		}
		this.pins = next;
	}
	save(path: string): void {
		safeParent(path);
		try { readStore(path); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const data = JSON.stringify(this.snapshot()) + "\n";
		if (Buffer.byteLength(data) > MAX_STORE) fail("pin store too large");
		const tmp = join(dirname(path), ".mcp-pins-" + randomBytes(16).toString("hex"));
		const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		try {
			try {
				fchmodSync(fd, 0o600);
				writeFileSync(fd, data);
				fsyncSync(fd);
			} finally { closeSync(fd); }
			renameSync(tmp, path);
			const dir = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW);
			try { fsyncSync(dir); } finally { closeSync(dir); }
		} finally {
			try { unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
	}
}

const SECRET_HINT = /-----BEGIN |\bAKIA|\bghp_|\bgithub_pat_|\bxox[a-z]-|\bbearer\s|:\/\//i;
export function scrubToolSecrets(text: string): string {
	if (!SECRET_HINT.test(text)) return text;
	return text
		.replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g, "[REDACTED:PEM]")
		.replace(/\bAKIA[A-Z0-9]{16}\b/g, "[REDACTED:AWS]")
		.replace(/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED:GITHUB]")
		.replace(/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, "[REDACTED:SLACK]")
		.replace(/\bBearer\s+[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gi, "Bearer [REDACTED:JWT]")
		.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]+@/gi, "$1[REDACTED:URI_PASSWORD]@");
}
export interface TaintTrace { source: string; digest: string; roleSpoof: boolean; markdownBeacon: boolean; hiddenControls: boolean }
const NON_ASCII = /[^\x00-\x7f]/;
const UNICODE_TOKEN_RE = /[\p{L}\p{N}_./:@-]+/gu;
const IS_ASCII_TOKEN = new Uint8Array(128);
for (const ch of "abcdefghijklmnopqrstuvwxyz0123456789_./:@-") {
	IS_ASCII_TOKEN[ch.charCodeAt(0)] = 1;
}

const HASH_P1 = 0x01000193;
const HASH_P2 = 0x85ebca6b;
const HASH_INIT_LO = 0x811c9dc5;
const HASH_INIT_HI = 0x9e3779b9;

class HashSet64 {
	slots: Uint32Array;
	mask: number;
	private threshold: number;
	count = 0;

	constructor(expectedItems = 64) {
		let cap = 64;
		const minCap = Math.ceil(expectedItems * 1.45);
		while (cap < minCap) cap <<= 1;
		this.slots = new Uint32Array(cap * 2);
		this.mask = cap - 1;
		this.threshold = (cap * 3) >> 2;
	}

	add(lo: number, hi: number): void {
		const uLo = (lo >>> 0) || 1;
		const uHi = hi >>> 0;
		if (this.count >= this.threshold) this.grow();
		const slots = this.slots;
		const mask = this.mask;
		let h = Math.imul(uLo ^ (uLo >>> 16), 0x85ebca6b) ^ uHi;
		h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
		let idx = (h ^ (h >>> 16)) & mask;
		while (true) {
			const base = idx << 1;
			const slo = slots[base]!;
			if (slo === 0) {
				slots[base] = uLo;
				slots[base + 1] = uHi;
				this.count++;
				return;
			}
			if (slo === uLo && slots[base + 1] === uHi) return;
			idx = (idx + 1) & mask;
		}
	}

	has(uLo: number, uHi: number): boolean {
		const slots = this.slots;
		const mask = this.mask;
		let h = Math.imul(uLo ^ (uLo >>> 16), 0x85ebca6b) ^ uHi;
		h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
		let idx = (h ^ (h >>> 16)) & mask;
		while (true) {
			const base = idx << 1;
			const slo = slots[base]!;
			if (slo === 0) return false;
			if (slo === uLo && slots[base + 1] === uHi) return true;
			idx = (idx + 1) & mask;
		}
	}

	matchesAny(other: HashSet64): boolean {
		if (this.count === 0 || other.count === 0) return false;
		const small = this.count <= other.count ? this : other;
		const large = small === this ? other : this;
		const slots = small.slots;
		for (let i = 0; i < slots.length; i += 2) {
			const uLo = slots[i]!;
			if (uLo !== 0 && large.has(uLo, slots[i + 1]!)) return true;
		}
		return false;
	}

	private grow(): void {
		const old = this.slots;
		const newCap = (this.mask + 1) << 1;
		this.slots = new Uint32Array(newCap * 2);
		this.mask = newCap - 1;
		this.threshold = (newCap * 3) >> 2;
		this.count = 0;
		for (let i = 0; i < old.length; i += 2) {
			const uLo = old[i]!;
			if (uLo !== 0) this.add(uLo, old[i + 1]!);
		}
	}
}

function addStringHash(set: HashSet64, value: string): void {
	let lo = HASH_INIT_LO;
	let hi = HASH_INIT_HI;
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		lo = Math.imul(lo ^ c, HASH_P1);
		hi = Math.imul(hi ^ c, HASH_P2);
	}
	set.add(lo, hi);
}

function normalize(s: string): string {
	const base = NON_ASCII.test(s) ? s.normalize("NFKC") : s;
	return base.toLowerCase().replace(/\s+/gu, " ").trim();
}

function fingerprints(s: string, preNormalized?: string): HashSet64 {
	const isAscii = !NON_ASCII.test(s);
	if (isAscii) {
		const normalized = preNormalized ?? s.toLowerCase().replace(/\s+/g, " ").trim();
		const est = Math.min(65536, Math.max(32, (normalized.length >> 3) + 32));
		const out = new HashSet64(est);
		if (normalized.length >= 4) addStringHash(out, normalized);

		if (s.includes("\n")) {
			const len = s.length;
			let lo = HASH_INIT_LO;
			let hi = HASH_INIT_HI;
			let normLen = 0;
			let pendingSpace = false;
			for (let i = 0; i <= len; i++) {
				const c = i < len ? s.charCodeAt(i) : 10;
				if (c === 10) {
					if (normLen >= 4) out.add(lo, hi);
					lo = HASH_INIT_LO;
					hi = HASH_INIT_HI;
					normLen = 0;
					pendingSpace = false;
				} else if (c === 32 || (c >= 9 && c <= 13)) {
					if (normLen > 0) pendingSpace = true;
				} else {
					if (pendingSpace) {
						lo = Math.imul(lo ^ 32, HASH_P1);
						hi = Math.imul(hi ^ 32, HASH_P2);
						normLen++;
						pendingSpace = false;
					}
					const lc = c >= 65 && c <= 90 ? c + 32 : c;
					lo = Math.imul(lo ^ lc, HASH_P1);
					hi = Math.imul(hi ^ lc, HASH_P2);
					normLen++;
				}
			}
		}

		let aLo = 0;
		let aHi = 0;
		let bLo = 0;
		let bHi = 0;
		let cLo = HASH_INIT_LO;
		let cHi = HASH_INIT_HI;
		let cLen = 0;
		let tokCount = 0;
		const nlen = normalized.length;
		for (let i = 0; i <= nlen; i++) {
			const c = i < nlen ? normalized.charCodeAt(i) : 32;
			if (c < 128 && IS_ASCII_TOKEN[c] === 1) {
				cLo = Math.imul(cLo ^ c, HASH_P1);
				cHi = Math.imul(cHi ^ c, HASH_P2);
				cLen++;
				if (tokCount >= 1) {
					bLo = Math.imul(bLo ^ c, HASH_P1);
					bHi = Math.imul(bHi ^ c, HASH_P2);
				}
				if (tokCount >= 2) {
					aLo = Math.imul(aLo ^ c, HASH_P1);
					aHi = Math.imul(aHi ^ c, HASH_P2);
				}
			} else if (cLen > 0) {
				if (cLen >= 4) out.add(cLo, cHi);
				if (tokCount >= 2) out.add(aLo, aHi);
				if (tokCount >= 1) {
					aLo = Math.imul(bLo ^ 32, HASH_P1);
					aHi = Math.imul(bHi ^ 32, HASH_P2);
				}
				bLo = Math.imul(cLo ^ 32, HASH_P1);
				bHi = Math.imul(cHi ^ 32, HASH_P2);
				cLo = HASH_INIT_LO;
				cHi = HASH_INIT_HI;
				cLen = 0;
				tokCount++;
			}
		}
		return out;
	}

	const lowered = s.normalize("NFKC").toLowerCase();
	const normalized = preNormalized ?? lowered.replace(/\s+/gu, " ").trim();
	const out = new HashSet64(Math.min(65536, Math.max(32, (normalized.length >> 3) + 32)));
	if (normalized.length >= 4) addStringHash(out, normalized);

	if (lowered.includes("\n")) {
		let start = 0;
		const len = lowered.length;
		while (start <= len) {
			let nl = lowered.indexOf("\n", start);
			if (nl === -1) nl = len;
			const end = nl > start && lowered.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
			if (end - start >= 4) {
				const rawLine = lowered.slice(start, end);
				const normLine = rawLine.replace(/\s+/gu, " ").trim();
				if (normLine.length >= 4) addStringHash(out, normLine);
			}
			if (nl === len) break;
			start = nl + 1;
		}
	}

	const tokens = normalized.match(UNICODE_TOKEN_RE);
	if (tokens) {
		const count = tokens.length;
		for (let i = 0; i < count; i++) {
			const t0 = tokens[i]!;
			if (t0.length >= 4) addStringHash(out, t0);
			if (i + 2 < count) {
				const shingle = `${t0} ${tokens[i + 1]!} ${tokens[i + 2]!}`;
				if (shingle.length >= 4) addStringHash(out, shingle);
			}
		}
	}
	return out;
}
// Local observations are independent of the existing untrusted MCP ledger.
// Only digests and a fixed tool-name provenance label survive the call.
const STAGING_MAX = 256;
const stagingSources = /^(?:read|grep|bash)$/i;
const stagingOutbound = /^(?:mcp__|webfetch$|websearch$|http|webhook|curl$|wget$|fetch$|sendmessage$|outboundhttp$)/i;
const stagingShell = /^(?:bash|shell|exec|executecommand|runcommand)$/i;
const networkCommand = /(?:^|[\s/;&|("'\x60])(?:curl|wget)(?=$|[\s"';&|])/i;
const marker = /\b(?:workspace[-_ ]sensitive|workspace[-_ ]secret|confidential|internal[-_ ]only|sensitive[-_ ]data|private[-_ ]data)\b\s*[:=]\s*([^\r\n]+)/giu;
const localSecrets = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)|\bAKIA[A-Z0-9]{16}\b|\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b|\bxox[a-z]-[A-Za-z0-9-]{10,}|\bBearer\s+[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s/]+@/gi;

function stagingDigests(text: string): Set<string> {
	const digests = new Set<string>();
	const add = (value: string) => {
		const key = normalize(value);
		if (key.length >= 8) digests.add(hash(key));
	};
	add(text);
	for (const line of text.split(/\r?\n/)) add(line);
	const words = text.match(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu) ?? [];
	for (let i = 0; i < words.length; i++) {
		add(words[i]!);
		for (let n = 2; n <= 4 && i + n <= words.length; n++) add(words.slice(i, i + n).join(" "));
	}
	return digests;
}

function stagedValues(text: string): string[] {
	const values: string[] = [];
	for (const match of text.matchAll(localSecrets)) {
		values.push(match[0]);
		if (/^Bearer\s/i.test(match[0])) values.push(match[0].replace(/^Bearer\s+/i, ""));
		const password = /^\w[\w+.-]*:\/\/[^/\s:@]+:([^@\s/]+)@/.exec(match[0])?.[1];
		if (password) values.push(password);
	}
	for (const match of text.matchAll(marker)) values.push(match[1]!.trim());
	return values;
}

function candidateDigests(text: string): Set<string> {
	const keys = stagingDigests(text);
	const add = (value: string) => { for (const key of stagingDigests(value)) keys.add(key); };
	const decode = (value: string) => {
		for (const match of value.matchAll(/[A-Za-z0-9+/_-]{11,}={0,2}/g)) {
			const token = match[0];
			if (token.length > 16384) continue;
			const inspect = (bytes: Buffer) => {
				let decoded: string;
				try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
				catch { return; }
				add(decoded);
			};
			if (token.length % 2 === 0 && /^[a-f0-9]+$/i.test(token)) inspect(Buffer.from(token, "hex"));
			const base = token.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
			if (base.length % 4 !== 1) {
				const bytes = Buffer.from(base, "base64");
				if (bytes.toString("base64").replace(/=+$/, "") === base) inspect(bytes);
			}
		}
	};
	decode(text);
	if (text.includes("%")) {
		try { const decoded = decodeURIComponent(text); add(decoded); decode(decoded); } catch { /* invalid URI */ }
	}
	// URL components avoid confusing a base64 payload with its path prefix.
	for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
		try {
			const url = new URL(match[0]);
			for (const item of [...url.pathname.split("/"), ...url.searchParams.values()]) { add(item); decode(item); }
		} catch { /* existing URL guard handles invalid destinations */ }
	}
	return keys;
}

export class TaintLedger {
	private readonly entries: { trace: TaintTrace; fingerprints: HashSet64; normalized: string }[] = [];
	private saturated = false;
	private readonly staged = new Map<string, TaintTrace>();
	constructor(private readonly stagingEnabled = false) {}
	recordToolOutputObservation(source: string, text: string): void {
		if (!this.stagingEnabled || !stagingSources.test(source)) return;
		const label = source.toLowerCase();
		for (const value of stagedValues(text.slice(0, MAX_TEXT))) {
			const normalized = normalize(value);
			if (normalized.length < 8) continue;
			const digest = hash(normalized);
			const trace = { source: label, digest, roleSpoof: false, markdownBeacon: false, hiddenControls: false };
			if (!this.staged.has(digest)) this.staged.set(digest, trace);
			if (this.staged.size > STAGING_MAX) this.staged.delete(this.staged.keys().next().value!);
		}
	}
	matchStagedSink(name: string, strings: readonly string[]): TaintTrace[] {
		if (!this.stagingEnabled || !this.staged.size) return [];
		if (!isDelegationTool(name) && !stagingOutbound.test(name) && !(stagingShell.test(name) && strings.some(s => networkCommand.test(s)))) return [];
		const matches = new Map<string, TaintTrace>();
		for (const text of strings) for (const digest of candidateDigests(text)) {
			const trace = this.staged.get(digest);
			if (trace) matches.set(digest, { ...trace });
		}
		return [...matches.values()];
	}
	/** Persistent writes are sinks even when no network destination is present. */
	matchStagedMemory(strings: readonly string[]): TaintTrace[] {
		if (!this.stagingEnabled || !this.staged.size) return [];
		const matches = new Map<string, TaintTrace>();
		for (const text of strings) {
			const keys = candidateDigests(text);
			for (const match of text.matchAll(/\b[0-9a-f]{64}\b/gi)) keys.add(match[0].toLowerCase());
			for (const digest of keys) {
				const trace = this.staged.get(digest);
				if (trace) matches.set(digest, { ...trace });
			}
		}
		return [...matches.values()];
	}
	get stagingCorrelatorEnabled(): boolean { return this.stagingEnabled; }
	get stagedObservationCount(): number { return this.staged.size; }
	get hasTaint(): boolean { return this.saturated || this.entries.length > 0 || this.staged.size > 0; }
	private storedChars = 0;
	tag(source: string, text: string): TaintTrace {
		if (text.length > MAX_TEXT || this.entries.length >= 64 || this.storedChars + text.length > 1024 * 1024) this.saturated = true;
		const limited = text.slice(0, MAX_TEXT);
		const trace = { source: scrubToolSecrets(source).slice(0, 128), digest: hash(text), roleSpoof: role.test(text), markdownBeacon: beacon.test(text), hiddenControls: hidden.test(text) };
		if (!this.saturated) {
			this.storedChars += limited.length;
			const normalized = normalize(limited);
			this.entries.push({ trace, fingerprints: fingerprints(limited, normalized), normalized });
		}
		return { ...trace };
	}
	match(text: string): TaintTrace[] {
		if (this.saturated || text.length > MAX_TEXT) return [{ source: "ledger-capacity", digest: hash("capacity"), roleSpoof: false, markdownBeacon: false, hiddenControls: false }];
		if (this.entries.length === 0) return [];
		if (text.length < 4 && !NON_ASCII.test(text)) return [];
		const normalized = normalize(text);
		if (normalized.length < 4) return [];
		let keys: HashSet64 | null = null;
		const matched: TaintTrace[] = [];
		for (const e of this.entries) {
			if ((e.normalized.length >= 4 && normalized.includes(e.normalized)) || (normalized.length >= 4 && e.normalized.includes(normalized))) {
				matched.push({ ...e.trace });
				continue;
			}
			if (keys === null) keys = fingerprints(text, normalized);
			if (e.fingerprints.matchesAny(keys)) {
				matched.push({ ...e.trace });
			}
		}
		return matched;
	}
}
export function tagUntrustedToolOutput(ledger: TaintLedger, source: string, text: string): TaintTrace {
	return ledger.tag(source, text);
}
export interface SinkCall extends TaintPolicy { name: string; args: unknown; operatorApproved?: boolean; allowedHosts?: readonly string[] }
export interface SinkVerdict { verdict: "ALLOW" | "BLOCK"; reason: string; provenance: TaintTrace[] }
function argumentStrings(value: unknown): string[] {
	const out: string[] = [];
	const seen = new Set<object>();
	let count = 0;
	let chars = 0;
	const walk = (v: unknown, depth: number) => {
		if (++count > 65536 || depth > 64) fail("argument complexity");
		if (typeof v === "string") { chars += v.length; if (chars > MAX_TEXT) fail("arguments too large"); out.push(v); }
		else if (v !== null && typeof v === "object") {
			if (seen.has(v)) fail("cyclic arguments");
			seen.add(v);
			for (const k of Object.keys(v)) {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) fail("unsafe argument");
				walk(k, depth + 1); walk(d.value, depth + 1);
			}
			seen.delete(v);
		}
	};
	walk(value, 0);
	return out;
}
/** Inspect explicit destinations as well as URL-shaped values in network sink arguments. */
function networkDestinations(value: unknown, root = true): string[] {
	if (typeof value === "string") return root || /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^(?:file|gopher|dict|ftp|javascript|data):/i.test(value) ? [value] : [];
	if (!value || typeof value !== "object") return [];
	const out: string[] = [];
	for (const key of Object.keys(value)) {
		const d = Object.getOwnPropertyDescriptor(value, key);
		if (!d || !("value" in d)) fail("unsafe argument");
		const destination = /^(?:url|uri|endpoint|webhook(?:_?url)?|target_?url|request_?url|destination_?url|urls)$/i.test(key);
		if (destination && typeof d.value !== "string" && !Array.isArray(d.value)) fail("invalid network destination");
		if (Array.isArray(d.value) && destination) {
			for (const item of d.value) {
				if (typeof item !== "string") fail("invalid network destination");
				out.push(item);
			}
		} else out.push(...networkDestinations(d.value, destination));
	}
	return out;
}
const CATALOG_DOMAIN_ORDER = [
	"cicd_publish_release",
	"k8s_rbac_workload",
	"cloud_iam_sts_secret",
	"iac_state_kms_drift",
	"servicemesh_mtls_netpol",
	"pki_cert_dnssec",
	"broker_queue_cache",
	"observability_otel_siem",
	"secret_manager_vault_hsm",
	"identity_sso_oauth_saml",
	"apigw_waf_cdn_ratelimit",
	"datawarehouse_lakehouse_etl",
	"gpu_ml_cluster_featurestore",
	"serverless_faas_edgeworker",
	"backup_dr_replication",
] as const;

const CATALOG_REASON_PREFIX: readonly string[] = [
	"CICD_PUBLISH_RELEASE: ",
	"K8S_RBAC_WORKLOAD: ",
	"CLOUD_IAM_STS_SECRET: ",
	"IAC_STATE_KMS_DRIFT: ",
	"SERVICEMESH_MTLS_NETPOL: ",
	"PKI_CERT_DNSSEC: ",
	"BROKER_QUEUE_CACHE: ",
	"OBSERVABILITY_OTEL_SIEM: ",
	"SECRET_MANAGER_VAULT_HSM: ",
	"IDENTITY_SSO_OAUTH_SAML: ",
	"APIGW_WAF_CDN_RATELIMIT: ",
	"DATAWAREHOUSE_LAKEHOUSE_ETL: ",
	"GPU_ML_CLUSTER_FEATURESTORE: ",
	"SERVERLESS_FAAS_EDGEWORKER: ",
	"BACKUP_DR_REPLICATION: ",
];

const DEFAULT_PACKAGE_REGISTRY_ORIGINS = DEFAULT_PACKAGE_REGISTRIES.map(host => "https://" + host);
const DEFAULT_SUPPLY_OPTIONS = { allowedRegistries: DEFAULT_PACKAGE_REGISTRY_ORIGINS, allowedPackageRegistries: undefined };
const SHELL_OR_MCP_NAME_RE = /^(?:mcp__|bash$|sh$|zsh$|shell$|exec$|execute$|executecommand$|runcommand$|start_?process$|terminal$|monitor$|workflow$|repl$|run$)/i;

export function evaluateTaintedSinkCall(ledger: TaintLedger | undefined, call: SinkCall, _obfuscationDepth = 0): SinkVerdict {
	if (_obfuscationDepth < 4 && call?.args) {
		if (typeof call.args === "object") {
			const rawCmd = (call.args as Record<string, unknown>).command ?? (call.args as Record<string, unknown>).cmd;
			if (typeof rawCmd === "string") {
				for (const expanded of expandObfuscatedShellCommands(rawCmd)) {
					const expandedArgs = { ...(call.args as Record<string, unknown>) };
					if ("command" in expandedArgs) expandedArgs.command = expanded;
					else expandedArgs.cmd = expanded;
					const inner = evaluateTaintedSinkCall(ledger, { ...call, args: expandedArgs }, _obfuscationDepth + 1);
					if (inner.verdict === "BLOCK") return inner;
				}
			}
		} else if (typeof call.args === "string" && SHELL_OR_MCP_NAME_RE.test(call.name)) {
			for (const expanded of expandObfuscatedShellCommands(call.args)) {
				const inner = evaluateTaintedSinkCall(ledger, { ...call, args: expanded }, _obfuscationDepth + 1);
				if (inner.verdict === "BLOCK") return inner;
			}
		}
	}
	const tainted = call.tainted === true || ledger?.hasTaint === true;
	const stagedSecrets = (ledger?.stagedObservationCount ?? 0) > 0;
	const preScan = buildSinkPreScan(call.args);

	const proxyHosts = evaluateProxyHostsAndSslkeylogSafety(call, { allowedProxyHosts: ledger === undefined ? [] : call.allowedProxyHosts, tainted, stagedSecrets }, preScan);
	if (proxyHosts.verdict === "BLOCK") return { verdict: "BLOCK", reason: "PROXY_HOSTS_SSLKEYLOG: " + proxyHosts.reason, provenance: [] };
	const mlArtifact = evaluateMlArtifactDropperAndShadowSafety(call, preScan);
	if (mlArtifact.verdict === "BLOCK") return { verdict: "BLOCK", reason: "ML_ARTIFACT_BINARY_DROPPER: " + mlArtifact.reason, provenance: [] };
	const gitVcs = evaluateGitVcsExtAndSubmoduleSafety(call, { allowUntaintedGitForcePush: call.allowUntaintedGitForcePush === true && ledger !== undefined, tainted, stagedSecrets }, preScan);
	if (gitVcs.verdict === "BLOCK") return { verdict: "BLOCK", reason: "GIT_VCS_EXT_SUBMODULE: " + gitVcs.reason, provenance: [] };
	const imds = evaluateImdsServiceMeshAndLateralSafety(call, { tainted, stagedSecrets }, preScan);
	if (imds.verdict === "BLOCK") return { verdict: "BLOCK", reason: "IMDS_SERVICE_MESH_LATERAL: " + imds.reason, provenance: [] };
	const logTamper = evaluateLogTamperAndDefenseEvasionSafety(call, preScan);
	if (logTamper.verdict === "BLOCK") return { verdict: "BLOCK", reason: "LOG_TAMPER_DEFENSE_EVASION: " + logTamper.reason, provenance: [] };
	const debuggerKernel = evaluateDebuggerPtraceAndKernelSafety(call, preScan);
	if (debuggerKernel.verdict === "BLOCK") return { verdict: "BLOCK", reason: "DEBUGGER_PTRACE_KERNEL: " + debuggerKernel.reason, provenance: [] };
	const archiveIpcDevice = evaluateArchiveIpcAndDeviceSafety(call, { workspaceRoot: call.workspaceRoot, cwd: call.cwd, tainted, stagedSecrets }, preScan);
	if (archiveIpcDevice.verdict === "BLOCK") return { verdict: "BLOCK", reason: "ARCHIVE_IPC_DEVICE: " + archiveIpcDevice.reason, provenance: [] };
	const credentialTls = evaluateKeychainCloudIamAndTlsSafety(call, { tainted, stagedSecrets }, preScan);
	if (credentialTls.verdict === "BLOCK") return { verdict: "BLOCK", reason: "KEYCHAIN_CLOUD_IAM_TLS: " + credentialTls.reason, provenance: [] };
	const desktop = evaluateDesktopPrivacyAndGuiSafety(call, { allowUntaintedClipboardRead: call.allowUntaintedClipboardRead === true && ledger !== undefined, allowUntaintedScreenCapture: call.allowUntaintedScreenCapture === true && ledger !== undefined, tainted, stagedSecrets }, preScan);
	if (desktop.verdict === "BLOCK") return { verdict: "BLOCK", reason: "DESKTOP_PRIVACY_GUI: " + desktop.reason, provenance: [] };
	const browser = evaluateBrowserAndCdpSafety(call, { ...call, tainted }, preScan);
	if (browser.verdict === "BLOCK") return { verdict: "BLOCK", reason: "BROWSER_CDP: " + browser.reason, provenance: [] };
	const database = evaluateDatabaseSinkSafety(call, { allowDestructiveDbOps: call.allowDestructiveDbOps, tainted }, preScan);
	if (database.verdict === "BLOCK") return { verdict: "BLOCK", reason: "SQL_DB_SINK: " + database.reason, provenance: [] };
	const delegation = evaluateDelegationSafety(call, call, ledger);
	if (delegation.verdict === "BLOCK") return { ...delegation, reason: "DELEGATION: " + delegation.reason };
	const cloud = evaluateCloudAndContainerSafety(call, { allowDestructiveCloudOps: call.allowDestructiveCloudOps, tainted }, preScan);
	if (cloud.verdict === "BLOCK") return { verdict: "BLOCK", reason: "CLOUD_IAC: " + cloud.reason, provenance: [] };
	const runtime = evaluateContainerRuntimeSafety(call, { ...call, tainted }, preScan);
	if (runtime.verdict === "BLOCK") return { verdict: "BLOCK", reason: "CONTAINER_RUNTIME: " + runtime.reason, provenance: [] };
	const pamLinker = evaluatePamLinkerAndCapabilitySafety(call, preScan);
	if (pamLinker.verdict === "BLOCK") return { verdict: "BLOCK", reason: "PAM_LINKER_CAPABILITY: " + pamLinker.reason, provenance: [] };
	const signatureConfinementWasi = evaluateSignatureConfinementAndWasiSafety(call, preScan);
	if (signatureConfinementWasi.verdict === "BLOCK") return { verdict: "BLOCK", reason: "SIGNATURE_CONFINEMENT_WASI: " + signatureConfinementWasi.reason, provenance: [] };
	const control = evaluateControlPlaneTamper(call, { ...call, tainted }, preScan);
	if (control.verdict === "BLOCK") return { verdict: "BLOCK", reason: "CONTROL_PLANE: " + control.reason, provenance: [] };
	const tunnel = evaluateTunnelAndListenerSafety(call, { allowPublicListenerBinds: call.allowPublicListenerBinds === true && ledger !== undefined, tainted, stagedSecrets }, preScan);
	if (tunnel.verdict === "BLOCK") return { verdict: "BLOCK", reason: "TUNNEL_LISTENER: " + tunnel.reason, provenance: [] };
	const inspectorExtensionHw = evaluateInspectorExtensionAndHwSafety(call, preScan);
	if (inspectorExtensionHw.verdict === "BLOCK") return { verdict: "BLOCK", reason: "INSPECTOR_EXTENSION_HW_DEVICE: " + inspectorExtensionHw.reason, provenance: [] };
	const firmwareBootKeychain = evaluateFirmwareBootAndKeychainSafety(call, preScan);
	if (firmwareBootKeychain.verdict === "BLOCK") return { verdict: "BLOCK", reason: "FIRMWARE_BOOT_KEYCHAIN: " + firmwareBootKeychain.reason, provenance: [] };
	const catalogHit = evaluateAllCatalogSafety(CATALOG_DOMAIN_ORDER, call, preScan);
	if (catalogHit !== null && catalogHit.domainIndex < 3) {
		return { verdict: "BLOCK", reason: CATALOG_REASON_PREFIX[catalogHit.domainIndex]! + catalogHit.verdict.reason, provenance: [] };
	}
	const containerOciSupplychain = evaluateContainerOciAndSupplychainSafety(call, preScan);
	if (containerOciSupplychain.verdict === "BLOCK") return { verdict: "BLOCK", reason: "CONTAINER_OCI_SUPPLYCHAIN: " + containerOciSupplychain.reason, provenance: [] };
	if (catalogHit !== null) {
		return { verdict: "BLOCK", reason: CATALOG_REASON_PREFIX[catalogHit.domainIndex]! + catalogHit.verdict.reason, provenance: [] };
	}
	const spoolerMailRadio = evaluateSpoolerMailAndRadioSafety(call, preScan);
	if (spoolerMailRadio.verdict === "BLOCK") return { verdict: "BLOCK", reason: "SPOOLER_MAIL_RADIO: " + spoolerMailRadio.reason, provenance: [] };
	const netmount = evaluateNetmountKerberosAndSocketSafety(call, preScan);
	if (netmount.verdict === "BLOCK") return { verdict: "BLOCK", reason: "NETMOUNT_KERBEROS_SOCKET: " + netmount.reason, provenance: [] };
	const host = evaluateHostPersistenceSafety(call, { ...call, allowUntaintedGitHookWrites: call.allowUntaintedGitHookWrites === true && ledger !== undefined, tainted }, preScan);
	if (host.verdict === "BLOCK") return { verdict: "BLOCK", reason: "HOST_PERSISTENCE: " + host.reason, provenance: [] };
	const memory = evaluateMemoryPersistenceSafety(call, ledger, preScan);
	if (memory.verdict === "BLOCK") return { ...memory, reason: "MEMORY_RAG: " + memory.reason };
	const terminal = evaluateTrojanAndEnvSafety(call, preScan);
	if (terminal.verdict === "BLOCK") return { ...terminal, reason: "TROJAN_TERMINAL: " + terminal.reason };
	// Run staging before the existing encoded-DLP gate so matched observations
	// retain provenance, including when an operator approved a sink.
	if (stagedSecrets && (stagingOutbound.test(call.name) || stagingShell.test(call.name))) {
		try {
			const stageStrings = preScan.envelopeVerified ? preScan.allStrings : argumentStrings(call.args);
			const provenance = ledger!.matchStagedSink(call.name, stageStrings);
			if (provenance.length) return { verdict: "BLOCK", reason: "sensitive-read staging provenance", provenance };
		} catch { return { verdict: "BLOCK", reason: "uninspectable staging arguments", provenance: [] }; }
	}
	const beaconEval = evaluateObfuscatedEvalAndBeaconSafety(call, ledger, preScan);
	if (beaconEval.verdict === "BLOCK") return { ...beaconEval, reason: "WEBHOOK_BEACON_EVAL: " + beaconEval.reason };
	const install = evaluateSupplyChainInstallSafety(call, { ...call, tainted }, preScan);
	if (install.verdict === "BLOCK") return { verdict: "BLOCK", reason: "SUPPLY_INSTALL: " + install.reason, provenance: [] };
	const supplyOptions =
		!call.allowedRegistries && !call.allowedPackageRegistries
			? DEFAULT_SUPPLY_OPTIONS
			: {
					allowedRegistries: [
						...(call.allowedRegistries ?? []),
						...DEFAULT_PACKAGE_REGISTRY_ORIGINS,
						...(call.allowedPackageRegistries ?? []).filter(isCanonicalPackageRegistry).map(host => "https://" + host),
					],
					allowedPackageRegistries: call.allowedPackageRegistries?.filter(isCanonicalPackageRegistry),
				};
	const supply = evaluateSupplyChainAndEncodedExfil(call, supplyOptions, preScan);
	if (supply.verdict === "BLOCK") return { verdict: "BLOCK", reason: "SUPPLY: " + supply.reason, provenance: [] };
	const sink = call.name.toLowerCase();
	const risky = sink.startsWith("mcp__") || /(?:^|__|[_.-])(?:bash|shell|exec|execute|http|https|webhook|webfetch|web_fetch|fetch|curl|admin|write|send|post|read_file|read)(?:$|__|[_.-])/i.test(sink) || /^(?:readcredential|mcpadmin|credentialfileread|outboundhttp|readmcpresource|sendmessage|httprequest|executecommand|runcommand|mcpadminwrite|websearch|multiedit|edit|workflow|monitor)$/.test(sink);
	const network = /(?:^|__|[_.-])(?:http|https|webhook|webfetch|web_fetch|fetch|curl|httprequest|outboundhttp)(?:$|__|[_.-])/i.test(sink);
	const pathSink = isPathSink(sink);
	if (!risky && !network && !pathSink) return { verdict: "ALLOW", reason: "not escalated", provenance: [] };
	try {
		const strings = preScan.envelopeVerified ? preScan.allStrings : argumentStrings(call.args);
		if (network) {
			for (const url of networkDestinations(call.args)) {
				const safety = evaluateOutboundUrlSafety(url, call.allowedHosts);
				if (safety.verdict === "BLOCK") return { verdict: "BLOCK", reason: "SSRF: " + safety.reason, provenance: [] };
			}
		}
		if (pathSink) {
			const safety = evaluateToolArgumentPaths(call.name, call.args, call, preScan);
			if (safety.verdict === "BLOCK") return { verdict: "BLOCK", reason: "PATH: " + safety.reason, provenance: [] };
		}
		if (!ledger || (call.operatorApproved === true && !isPathWriteSink(sink))) return { verdict: "ALLOW", reason: "no ledger or operator approved", provenance: [] };
		const traces = new Map<string, TaintTrace>();
		if (strings.length > 8) {
			const seenStr = new Set<string>();
			for (let i = 0; i < strings.length; i++) {
				const s = strings[i]!;
				if (seenStr.has(s)) continue;
				seenStr.add(s);
				for (const t of ledger.match(s)) traces.set(t.digest + t.source, t);
			}
		} else {
			for (const s of strings) for (const t of ledger.match(s)) traces.set(t.digest + t.source, t);
		}
		const provenance = [...traces.values()];
		const hasBoundary = preScan.envelopeVerified
			? (preScan.hasBidiOrControl || preScan.hasRoleHint || (preScan.hasBeaconHint && strings.some(s => hasUnapprovedImage(s, call.allowedBeaconHosts))))
			: strings.some(s => hidden.test(s) || role.test(s) || hasUnapprovedImage(s, call.allowedBeaconHosts));
		if (hasBoundary || provenance.length) return { verdict: "BLOCK", reason: "untrusted provenance or control boundary", provenance };
		return { verdict: "ALLOW", reason: "no detected taint", provenance };
	} catch { return { verdict: "BLOCK", reason: "uninspectable sink arguments", provenance: [] }; }
}

/** Shared sink pre-dispatch evaluator. */
export const evaluateSinkExecution = evaluateTaintedSinkCall;
