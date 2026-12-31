/** Offline lexical admission for TLS key logging, proxy configuration, host routing and environment disclosure.
 * This is a defense-in-depth check, not a shell interpreter or an OS sandbox. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_PROXY, K_ENV, K_PATH, K_URL, type SinkPreScan } from "./sink-prescan.ts";

export interface ProxyHostsSslkeylogPolicy {
	allowedProxyHosts?: readonly string[];
	tainted?: boolean;
	stagedSecrets?: boolean;
}
export interface ProxyHostsSslkeylogCall extends ProxyHostsSslkeylogPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (s: string) => s.toLowerCase().replace(/[_\s.-]/g, "");
const exe = (s: string) => (s.split("/").at(-1) ?? "").toLowerCase();
const shell = /^(?:bash|sh|zsh|shell|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const writeSink = /^(?:write|writefile|edit|editfile|editblock|applypatch|patch|replace|append|appendfile|delete|deletefile|remove|move|movefile|rename|copy|copyfile|truncate|unlink)$/;
const proxyKey = /^(?:http_proxy|https_proxy|all_proxy)$/i;
const caKey = /^(?:NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/;
const compromised = (p: ProxyHostsSslkeylogPolicy) => p.tainted === true || p.stagedSecrets === true;
const protectedPath = (value: string) => /^\/(?:private\/)?etc\/(?:hosts|resolv\.conf|nsswitch\.conf)$/.test(posix.normalize(value));
const caRoots = ["/etc/ssl/certs/", "/etc/pki/tls/certs/", "/etc/pki/ca-trust/extracted/", "/System/Library/"];
function proxy(value: unknown, policy: ProxyHostsSslkeylogPolicy): void {
	if (compromised(policy) || typeof value !== "string" || !value || /[\s\\$%]/.test(value)) deny("untrusted proxy override");
	try {
		const raw = value as string;
		const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
		const host = url.hostname.replace(/\.$/, "").toLowerCase();
		if (!/^(?:https?|socks[45]h?)?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash ||
			(url.pathname !== "/" && url.pathname !== "") || !policy.allowedProxyHosts?.includes(host)) deny("untrusted proxy override");
	} catch { deny("untrusted proxy override"); }
}
function environment(key: string, value: unknown, policy: ProxyHostsSslkeylogPolicy): void {
	if (key === "SSLKEYLOGFILE") deny("TLS key logging");
	if (proxyKey.test(key)) proxy(value, policy);
	if (caKey.test(key)) {
		if (typeof value !== "string" || /[\s\\$%]/.test(value) || posix.normalize(value) !== value ||
			!caRoots.some(root => value.startsWith(root) && value.length > root.length) &&
			!["/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/cert.pem"].includes(value)) deny("untrusted CA override");
	}
}
const outbound = /^(?:curl|wget|nc|ncat|netcat|scp|sftp|ssh|ftp|rsync|socat|http|https|httpie)$/;
const fileWriter = /^(?:tee|touch|truncate|rm|mv|cp|install|ln|chmod|chown|chgrp|vi|vim|nano|ed|patch|unlink|dd)$/;
function inspect(raw: string, policy: ProxyHostsSslkeylogPolicy, depth = 0, inheritedNetwork = false): void {
	if (depth > 8) deny("command nesting");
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
		else if (/[;&|\n()]/.test(ch)) end();
		else if (/[<>]/.test(ch)) {
			flush();
			let op = ch;
			if (raw[i + 1] === ch) { op += ch; i++; }
			words.push(op);
		} else if (/\s/.test(ch)) flush();
		else { word += ch; started = true; }
	}
	end();
	const connected = /[|<>]/.test(raw);
	const network = inheritedNetwork || connected && segments.some(segment => segment.some(w => outbound.test(exe(w))));
	for (const segment of segments) {
		let i = 0;
		let dump = false;
		while (i < segment.length) {
			const w = segment[i]!;
			const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w);
			if (assignment) { environment(assignment[1]!, assignment[2], policy); i++; continue; }
			const tool = exe(w);
			if (tool === "env") {
				i++;
				while (/^(?:-i|--ignore-environment|-0|--null)$/.test(segment[i] ?? "")) i++;
				if (i === segment.length || segment[i] === "|" || /^[<>]/.test(segment[i] ?? "")) dump = true;
				continue;
			}
			if (/^(?:command|exec|nohup|time|sudo|builtin)$/.test(tool)) { i++; continue; }
			if (tool === "export" && segment[i + 1] !== "-p" && segment[i + 1] !== undefined) { i++; continue; }
			break;
		}
		const tool = exe(segment[i] ?? "");
		const args = segment.slice(i + 1);
		const has = (value: string) => args.includes(value);
		if (tool === "mitmproxy" || tool === "mitmdump") deny("MITM proxy execution");
		if (tool === "curl") for (let j = 0; j < args.length; j++) {
			const arg = args[j]!;
			if (/^--proxy-insecure(?:=|$)/.test(arg)) deny("proxy TLS verification bypass");
			if (/^(?:-x|--proxy|--preproxy|--socks[45](?:-hostname|a)?)$/.test(arg)) proxy(args[++j], policy);
			else if (/^(?:--proxy|--preproxy|--socks[45](?:-hostname|a)?)=/.test(arg)) proxy(arg.slice(arg.indexOf("=") + 1), policy);
			else if (/^-x.+/.test(arg)) proxy(arg.slice(2), policy);
		}
		if (tool === "networksetup" && args.some(a => /^-set(?:webproxy|securewebproxy|dnsservers|socksfirewallproxy)$/.test(a)) ||
			tool === "scutil" && has("--dns") || tool === "resolvectl" && has("dns") ||
			tool === "ip" && has("route") && args.some(a => /^(?:add|replace|del|delete)$/.test(a)) ||
			tool === "route" && args.some(a => /^(?:add|change|delete)$/.test(a))) deny("host routing mutation");
		if (segment.some((w, j) => /^>/.test(w) && protectedPath(segment[j + 1] ?? "")) ||
			(fileWriter.test(tool) || tool === "sed" && args.some(a => /^-i/.test(a))) &&
			args.some(a => protectedPath(a.replace(/^(?:of|if)=/, "")))) deny("protected DNS file mutation");
		if (tool === "printenv" && args.filter(a => !/^[<>]/.test(a)).length === 0 ||
			tool === "printenv" && connected || tool === "export" && has("-p") || tool === "declare" && has("-x") || tool === "export" && args.length === 0) dump = true;
		if (dump && (network || compromised(policy))) deny("bulk environment disclosure");
		if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool)) {
			const flag = args.findIndex(a => /^-[a-z]*c[a-z]*$/.test(a));
			if (flag >= 0) inspect(args[flag + 1] ?? "", policy, depth + 1, network);
		}
	}
}
export function evaluateProxyHostsAndSslkeylogSafety(call: ProxyHostsSslkeylogCall, policy: ProxyHostsSslkeylogPolicy = call, preScan?: SinkPreScan): Verdict {
	const kind = norm(call.name.split("__").at(-1) ?? "");
	const isShell = shell.test(kind);
	const isWrite = writeSink.test(kind);
	if (!isShell && !isWrite && !/^mcp__/i.test(call.name)) return { verdict: "ALLOW", reason: "not an execution or write sink" };
	if (!isWrite && canSkipStandardCommandGuard(preScan, G_PROXY, K_PATH | K_URL | K_ENV)) {
		return { verdict: "ALLOW", reason: "proxy, routing and environment operation admitted" };
	}
	try {
		let count = 0, chars = 0;
		const active = new Set<object>();
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (isWrite && /^(?:path|filepath|filename|destination|target|source|outputpath|newpath|oldpath)$/.test(key) && protectedPath(v)) deny("protected DNS file mutation");
				if (commandField.test(key) || depth === 0 && isShell) inspect(v, policy);
				return;
			}
			if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") return;
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				if (key === "env" || key === "environment") environment(k, d!.value, policy);
				return [norm(k), d!.value] as const;
			});
			const executable = entries.find(([k]) => k === "executable")?.[1];
			const argv = entries.find(([k]) => /^(?:argv|args|arguments)$/.test(k))?.[1];
			if (typeof executable === "string" && Array.isArray(argv) && argv.every(x => typeof x === "string")) inspect([executable, ...argv].map(x => `'${x.replace(/'/g, "'\\''")}'`).join(" "), policy);
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) inspect(entries.map(([, x]) => x).join(" "), policy);
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		return { verdict: "ALLOW", reason: "proxy, routing and environment operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable arguments" };
	}
}
