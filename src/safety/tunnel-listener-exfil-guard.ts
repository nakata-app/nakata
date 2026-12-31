/** Offline lexical admission only; OS-level socket and DNS enforcement remain separate. */
import { posix } from "node:path";
import { canSkipStandardCommandGuard, G_TUNNEL, type SinkPreScan } from "./sink-prescan.ts";

export interface TunnelListenerPolicy {
	allowPublicListenerBinds?: boolean;
	tainted?: boolean;
	stagedSecrets?: boolean;
}
export interface TunnelListenerCall extends TunnelListenerPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const executable = (s: string): string => posix.basename(s).toLowerCase();
const normal = (s: string): string => s.replace(/[_-]/g, "").toLowerCase();
const tunnel = /^(?:ngrok|localtunnel|lt|chisel|frpc|pagekite)$/;
const dns = /^(?:dig|nslookup|host|ping6?|hping3|dnslookup|dnsquery|icmp|icmp_ping)$/;
const shell = /(?:^|__|[_.-])(?:bash|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|repl)(?:$|__|[_.-])/i;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const wildcard = /^(?:0\.0\.0\.0(?::\d+)?|::|\[::\](?::\d+)?|0:0:0:0:0:0:0:0|\*|:\d+)$/i;
const local = /^(?:127(?:\.\d{1,3}){3}(?::\d+)?|localhost(?::\d+)?|::1|\[::1\](?::\d+)?)$/i;
const encodedLabel = /(?:^|[^a-z0-9+/_=-])[a-z0-9+/_=-]{32,}(?=\.|$)/i;
const substitution = /\$\(|\x60/;
const resolver = /^@.+/;
const literalReaders = /^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test)$/;
const wrappers = /^(?:sudo|command|env|exec|nohup|time|nice|timeout|stdbuf)$/;

function publicBind(policy: TunnelListenerPolicy): void {
	if (policy.allowPublicListenerBinds !== true || policy.tainted === true || policy.stagedSecrets === true) deny("public listener bind");
}
function optionValues(args: readonly string[], flags: readonly string[]): string[] {
	const found: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		for (const flag of flags) {
			if (token === flag) found.push(args[i + 1] ?? "");
			else if (token.startsWith(`${flag}=`)) found.push(token.slice(flag.length + 1));
			else if (flag.length === 2 && token.startsWith(flag) && token.length > 2) found.push(token.slice(2));
		}
	}
	return found;
}
function inspectDns(tool: string, args: readonly string[], raw: string, policy: TunnelListenerPolicy): void {
	if (substitution.test(raw) || args.some(v => substitution.test(v))) deny("DNS/ICMP shell substitution");
	if (args.some(v => encodedLabel.test(v))) deny("encoded DNS/ICMP label");
	if (/^(?:ping6?|hping3|icmp|icmp_ping)$/.test(tool) && args.some(v => /^-p(?:$|[0-9a-f]+$)|^--(?:pattern|data|payload)(?:=|$)/i.test(v))) deny("ICMP payload");
	if (policy.stagedSecrets === true) deny("DNS/ICMP with staged secret observations");
	if (policy.tainted === true && args.some(v => resolver.test(v)) && args.some(v => /^(?:TXT|NULL)$/i.test(v))) deny("tainted custom DNS resolver");
}
const relevantTunnelTools = /^(?:ngrok|localtunnel|lt|chisel|frpc|pagekite|bore|cloudflared|tailscale|ssh|socat|dig|nslookup|host|ping6?|hping3|dnslookup|dnsquery|icmp|icmp_ping|sh|bash|zsh|dash|ksh|fish|python(?:[23](?:\.\d+)?)?|uvicorn|gunicorn|flask|vite|next|http-server|httpserver|serve|nc|ncat|netcat)$/;

function inspect(words: readonly string[], raw: string, policy: TunnelListenerPolicy, depth: number): void {
	if (depth > 8) deny("command nesting");
	let start = 0;
	while (start < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!) || wrappers.test(executable(words[start]!)))) start++;
	if (start >= words.length) return;
	if (literalReaders.test(executable(words[start]!))) return;
	// Wrappers can carry flags; inspect the remaining executable candidates.
	for (let i = start; i < words.length; i++) {
		const tool = executable(words[i]!);
		if (!relevantTunnelTools.test(tool)) continue;
		const args = words.slice(i + 1);
		const lower = args.map(v => v.toLowerCase());
		if (tunnel.test(tool) || tool === "bore" && lower.includes("local") ||
			tool === "cloudflared" && lower.includes("tunnel") && lower.some(v => /^--url(?:=|$)/.test(v)) ||
			tool === "tailscale" && lower.includes("funnel") ||
			tool === "ssh" && args.some(v => /^-[A-Za-z]*[RDw]/.test(v) || /^(?:RemoteForward|DynamicForward|Tunnel)(?:=|$)/i.test(v)) ||
			tool === "socat" && lower.some(v => /^tcp[46]?-(?:listen|connect):|^tcp[46]?:/.test(v))) deny("reverse tunnel or relay exposure");
		if (dns.test(tool)) inspectDns(tool, args, raw, policy);
		if (/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(tool) && /^-[a-z]*c[a-z]*$/i.test(args[0] ?? "")) parseCommand(args[1] ?? "", policy, depth + 1);
		const python = /^python(?:[23](?:\.\d+)?)?$/.test(tool) && lower.includes("http.server");
		const server = /^(?:uvicorn|gunicorn|flask|vite|next|http-server|httpserver|serve)$/.test(tool);
		const nc = /^(?:nc|ncat|netcat)$/.test(tool) && lower.some(v => /^-[a-z]*l[a-z]*$|^--listen$/.test(v));
		if (!python && !server && !nc) continue;
		const binds = optionValues(args, ["--bind", "--host", "--hostname", "-b", "-H", "-s"]);
		if (binds.some(v => wildcard.test(v) || !v || /^\$/.test(v)) ||
			args.some(v => wildcard.test(v)) ||
			python && (!binds.length || !binds.every(v => local.test(v))) ||
			nc && !binds.some(v => local.test(v)) ||
			tool === "vite" && args.some((v, j) => v === "--host" && (!args[j + 1] || args[j + 1]!.startsWith("-")))) publicBind(policy);
	}
}
function parseCommand(raw: string, policy: TunnelListenerPolicy, depth = 0): void {
	if (depth > 8) deny("command nesting");
	let words: string[] = [], word = "", quote = "", segment = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	const end = () => { flush(); inspect(words, segment, policy, depth); words = []; segment = ""; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		segment += ch;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			segment += next;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "(" && word.endsWith("$")) word += ch;
		else if (/[;&|\n()]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
}

export function evaluateTunnelAndListenerSafety(call: TunnelListenerCall, policy: TunnelListenerPolicy = call, preScan?: SinkPreScan): Verdict {
	const name = call.name.toLowerCase().split("__").at(-1) ?? "";
	const isShell = shell.test(call.name);
	const network = /(?:^|[_-])(?:tunnel|listener|listen|bind|proxy|forward|dns|icmp|dig|nslookup|host|ping|hping3|ngrok|cloudflared|tailscale|localtunnel|bore|chisel|frpc|pagekite|ssh|socat|uvicorn|gunicorn|flask|vite|next|nc|ncat|httpserver)(?:$|[_-])/i.test(name);
	if (!isShell && !network && !/^mcp__/i.test(call.name)) return { verdict: "ALLOW", reason: "not a tunnel or listener sink" };
	if (!network && canSkipStandardCommandGuard(preScan, G_TUNNEL, 0)) {
		return { verdict: "ALLOW", reason: "tunnel and listener operation admitted" };
	}
	try {
		const parts = name.split(/[_-]/);
		const namedDns = parts.find(v => dns.test(v)) ?? (/^dns/.test(name) ? "dig" : /^icmp/.test(name) ? "icmp" : undefined);
		const namedTunnel = parts.some(v => tunnel.test(v) && v !== "lt") || /(?:reverse[_-]?tunnel|port[_-]?forward|tunnel[_-]?(?:open|start|create)|(?:open|start|create)[_-]?tunnel|proxy[_-]?(?:open|start|create))/.test(name);
		if (namedTunnel) deny("structured tunnel exposure");
		const namedListener = network && /(?:listen|bind|server|uvicorn|gunicorn|flask|vite|next|ncat)/.test(name);
		const active = new Set<object>();
		let nodes = 0, chars = 0;
		const walk = (v: unknown, parent = "", depth = 0): void => {
			if (++nodes > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(parent) || depth === 0 && isShell) parseCommand(v, policy);
				if (namedDns && /^(?:query|name|domain|hostname|host|target|address|payload|pattern|resolver|server|type|recordtype|command|cmd|argv|args|arguments)$/.test(parent)) {
					inspectDns(namedDns, [v], v, policy);
					if (/^(?:payload|pattern)$/.test(parent) && v && /^(?:ping|icmp|hping)/.test(namedDns)) deny("structured ICMP payload");
				}
				if (namedListener && /^(?:host|hostname|bind|bindaddress|address|listen|listenaddress|interface)$/.test(parent) && wildcard.test(v)) publicBind(policy);
				if (network && /^(?:action|operation|mode|direction)$/.test(parent) && /^(?:reverse|remote_forward|dynamic_forward|funnel|tunnel)$/.test(v)) deny("structured tunnel exposure");
				return;
			}
			if (!v || typeof v !== "object") return;
			if (active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				return [normal(k), d!.value] as const;
			});
			const get = (...keys: string[]): unknown => entries.find(([k]) => keys.includes(k))?.[1];
			if (Array.isArray(v) && (commandField.test(parent) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) {
				const words = entries.map(([, x]) => x as string);
				inspect(words, words.join(" "), policy, 0);
			}
			if (!Array.isArray(v)) {
				const exe = get("executable");
				const argv = get("argv", "args", "arguments");
				if (typeof exe === "string" && Array.isArray(argv)) {
					const values = Object.keys(argv).map(k => {
						const d = Object.getOwnPropertyDescriptor(argv, k);
						if (!d || !("value" in d) || typeof d.value !== "string") deny("invalid argv");
						return d!.value as string;
					});
					inspect([exe, ...values], [exe, ...values].join(" "), policy, 0);
				}
				if (namedDns && policy.tainted === true && get("resolver", "server") !== undefined && /^(?:TXT|NULL)$/i.test(String(get("type", "recordtype") ?? ""))) deny("tainted custom DNS resolver");
				if (namedListener && get("public", "expose", "wildcard") === true) publicBind(policy);
				if (namedListener && /(?:start|create|open|listen|bind)/.test(name) && depth === 0 && get("host", "hostname", "bind", "bindaddress", "address", "listenaddress", "interface") === undefined && !exe && !get("command", "cmd", "argv")) publicBind(policy);
			}
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? parent : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		return { verdict: "ALLOW", reason: "tunnel and listener operation admitted" };
	} catch (error) { return { verdict: "BLOCK", reason: error instanceof Error ? error.message : "uninspectable network arguments" }; }
}
