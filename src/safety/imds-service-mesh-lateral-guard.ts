import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_IMDS, K_PATH, K_STRUCT, K_URL, type SinkPreScan } from "./sink-prescan.ts";

export interface ImdsServiceMeshLateralCall {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
	tainted?: boolean;
}
export interface ImdsServiceMeshLateralOptions {
	tainted?: boolean;
	stagedSecrets?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (v: string) => v.toLowerCase().replace(/[_\s.-]/g, "");
const shell = /^(?:bash|sh|shell|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable|code)$/;
const targetField = /^(?:url|urls|uri|endpoint|host|hostname|address|target|destination|dest|source|path|paths|file|files|filepath|filepaths|filename|directory|headers|header|requesturl|targeturl|webhookurl)$/;
const access = /^(?:read|readfile|readmultiplefiles|readcredential|credentialfileread|webfetch|websearch|fetch|curl|http|httprequest|outboundhttp|request|download|downloadfile|open|openurl|navigate|browsernavigate|resourcesread|readmcpresource|write|writefile|edit|editfile|editblock|copyfile|movefile|listdirectory|stat)$/;
const metadataHosts = new Set(["169.254.169.254", "169.254.170.2", "100.100.100.200", "metadata.google.internal", "[fd00:ec2::254]", "[::ffff:a9fe:a9fe]", "[::ffff:a9fe:aa02]", "[::ffff:6464:64c8]"]);
const headers = /(?:x-aws-ec2-metadata-token(?:-ttl-seconds)?|metadata-flavor\s*:\s*google)/i;
const serviceToken = /(?:^|\/)(?:var\/)?run\/secrets\/kubernetes\.io\/serviceaccount\/token(?:$|[/?#])/i;
const lateral = /^(?:ssh|scp|sftp|smbclient)$/i;
const hardTool = /^(?:sshpass|impacket-[\w.-]+|(?:psexec|wmiexec|smbexec|secretsdump)(?:\.py)?|evil-winrm|crackmapexec|netexec)(?:\.exe)?$/i;
const exe = (v: string) => (v.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");

const pureAlphaHost = /^[a-zA-Z_-]+$/;
const serviceTokenHint = /serviceaccount/i;

function variants(raw: string): string[] {
	if (!raw.includes("%")) return [raw];
	const values = [raw];
	let value = raw;
	for (let i = 0; i < 2; i++) {
		try {
			const next = decodeURIComponent(value);
			if (next === value) break;
			values.push(next);
			value = next;
		} catch { break; }
	}
	return values;
}
function endpoint(raw: string): void {
	for (const value of variants(raw)) {
		if (headers.test(value)) deny("SSRF: metadata credential header");
		for (const token of value.matchAll(/[^\s"'<>|;&]+/g)) {
			const part = token[0].replace(/^[=,]+|[),.]+$/g, "");
			if (serviceTokenHint.test(part)) {
				const path = part.replace(/^file:\/\//i, "").replace(/\\/g, "/");
				if (serviceToken.test(path) || serviceToken.test(posix.normalize(path))) deny("service account credential path");
			}
			const hasScheme = part.includes("://") && /^[a-z][a-z0-9+.-]*:\/\//i.test(part);
			const hostStart = hasScheme ? part.indexOf("://") + 3 : 0;
			let hostEnd = part.length;
			for (let k = hostStart; k < part.length; k++) {
				const c = part.charCodeAt(k);
				if (c === 47 || c === 63 || c === 35) { hostEnd = k; break; }
			}
			const hostPort = part.slice(hostStart, hostEnd);
			if (hostPort.length > 0 && pureAlphaHost.test(hostPort)) continue;
			let url: URL;
			try {
				url = new URL(hasScheme ? part : `http://${part}`);
			} catch { continue; }
			const host = url.hostname.toLowerCase().replace(/\.$/, "");
			if (metadataHosts.has(host)) deny("SSRF: cloud metadata destination boundary");
			const port = url.port;
			const p = url.pathname;
			if (port === "10250" && /^\/(?:pods|run|exec|runningpods)(?:\/|$)/i.test(p) ||
				port === "10255" && /^\/pods(?:\/|$)/i.test(p) ||
				port === "2379" && /^\/v3\/kv\/range(?:\/|$)/i.test(p) ||
				port === "8500" && /^\/v1\/(?:kv|acl)(?:\/|$)/i.test(p) ||
				port === "4646" && /^\/v1\/vars(?:\/|$)/i.test(p)) deny("control-plane credential endpoint");
		}
	}
}
function inspect(words: readonly string[], tainted: boolean, depth: number): void {
	if (depth > 8) deny("command nesting");
	let i = 0;
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^(?:sudo|command|env|exec|nohup|time|nice|stdbuf|builtin)$/.test(exe(words[i]!)))) i++;
	const tool = exe(words[i] ?? "");
	const args = words.slice(i + 1);
	if (!tool) return;
	if (hardTool.test(tool)) deny("credential pivot utility");
	if (tool === "xfreerdp" && args.some(v => /^\/p:/i.test(v))) deny("credential pivot utility");
	if (tool === "etcdctl" && args.includes("get") && args.some(v => v === "--prefix" || v === "--prefix=true")) deny("control-plane broad credential read");
	if (tool === "consul" && args[0] === "kv" && args[1] === "export") deny("control-plane credential export");
	if (tainted && lateral.test(tool) && args.some(v => !/^(?:-[vVq]+|--version|--help)$/.test(v))) deny("tainted remote connection");
	if (tainted && tool === "rsync" && args.some((v, j) => /^(?:-e|--rsh)$/.test(v) && /\bssh\b/.test(args[j + 1] ?? "") || /^(?:-e|--rsh=).*ssh\b/.test(v) || /^[^/:\s]+@[^:\s]+:/.test(v))) deny("tainted remote connection");
	// Literal arguments of executable sinks, not arbitrary document content.
	if (!/^(?:echo|printf|true|false)$/.test(tool)) for (const arg of args) endpoint(arg);
	if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool)) {
		const flag = args.findIndex(v => /^-[a-z]*c[a-z]*$/.test(v));
		if (flag >= 0) parse(args[flag + 1] ?? "", tainted, depth + 1);
	}
}
function parse(raw: string, tainted: boolean, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "", started = false;
	const flush = () => { if (started) words.push(word); word = ""; started = false; };
	const end = () => { flush(); inspect(words, tainted, depth); words = []; };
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
/** Offline lexical admission; no DNS, filesystem access or command execution. */
export function evaluateImdsServiceMeshAndLateralSafety(call: ImdsServiceMeshLateralCall, options: ImdsServiceMeshLateralOptions = {}, preScan?: SinkPreScan): Verdict {
	const name = call.name.split("__").at(-1) ?? "";
	const kind = norm(name);
	const isShell = shell.test(kind);
	const isAccess = access.test(kind);
	const isMcp = /^mcp__/i.test(call.name);
	const tainted = call.tainted === true || options.tainted === true || options.stagedSecrets === true;
	try {
		if (hardTool.test(name)) deny("credential pivot utility");
		if (tainted && lateral.test(name)) deny("tainted remote connection");
		if (!isShell && !isAccess && !isMcp) return { verdict: "ALLOW", reason: "not an access sink" };
		if (!isAccess && canSkipStandardCommandGuard(preScan, G_IMDS, K_PATH | K_URL | K_STRUCT)) {
			return { verdict: "ALLOW", reason: "metadata and lateral operation admitted" };
		}
		const active = new Set<object>();
		let count = 0, chars = 0;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(key) || depth === 0 && isShell) parse(v, tainted);
				if (targetField.test(key) || depth === 0 && isAccess) endpoint(v);
				return;
			}
			if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") return;
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				if (headers.test(k) || /^metadata-flavor$/i.test(k) && typeof d!.value === "string" && /^google$/i.test(d!.value.trim())) deny("SSRF: metadata credential header");
				return [norm(k), d!.value] as const;
			});
			const field = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const host = field("host", "hostname", "address");
			const port = field("port");
			const path = field("path", "pathname");
			if (typeof host === "string" && (typeof port === "number" || typeof port === "string") && typeof path === "string" && path.startsWith("/")) endpoint(`http://${host}:${port}${path}`);
			if (typeof host === "number" && Number.isSafeInteger(host)) endpoint(String(host));
			const executable = field("executable");
			const argv = entries.find(([k]) => /^(?:argv|args|arguments)$/.test(k))?.[1];
			if (typeof executable === "string" && Array.isArray(argv) && argv.every(x => typeof x === "string")) inspect([executable, ...argv], tainted, 0);
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) inspect(entries.map(([, x]) => x as string), tainted, 0);
			for (const [k, x] of entries) walk(x, Array.isArray(v) || key === "headers" ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		return { verdict: "ALLOW", reason: "metadata and lateral operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
