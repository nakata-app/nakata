import { G_BEACON_EVAL, type SinkPreScan } from "./sink-prescan.ts";
import { evaluateOutboundUrlSafety } from "./ssrf-guard.ts";
import { type SinkCall, type SinkVerdict, scrubToolSecrets, type TaintLedger } from "./taint-isolation.ts";

const shell = /(?:^|__)(?:bash|shell|exec|execute|executecommand|runcommand|start_process|startprocess|terminal|repl|monitor|workflow|run_code|execute_code)$/i;
const messaging = /^(?:github_create_comment|github_create_issue|github_add_issue_comment|github_create_pull_request_comment|slack_post|slack_send_message|discord_webhook|discord_send|telegram_send|send_email|sendemail|webhook_post|webhook|post_message|send_message|sendmessage|wire_send|peer_send)$/i;
const cliPost = /(?:^|[\s/;&|])gh\s+(?:pr\s+comment|issue\s+(?:create|comment))\b/i;
const commandField = /^(?:command|cmd|script|code|shell_?command|argv|args|arguments|executable)$/i;
const endpointField = /^(?:url|uri|endpoint|webhook(?:_?url)?|target_?url|destination_?url|request_?url|api_?url|server_?url)$/i;
const inline = /(?:^|[\s/;&|("'])(?:python(?:[23](?:\.\d+)?)?|node(?:js)?|bun|deno)\s+(?:[^\s;&|]+\s+){0,5}(?:-[ce]|--eval)(?:\s|=|["'])/i;
const decode = /\b(?:base64\s*\.\s*(?:b64decode|urlsafe_b64decode|decodebytes)|Buffer\s*\.\s*from\s*\([^;\n]{0,4096}["'](?:base64|base64url|hex)["']|atob\s*\(|binascii\s*\.\s*unhexlify|bytes\s*\.\s*fromhex)/i;
const execute = /\b(?:exec|eval|Function)\s*\(/;
const unsafeLoad = /\b(?:pickle\s*\.\s*loads?|marshal\s*\.\s*loads?|yaml\s*\.\s*unsafe_load(?:_all)?)\s*\(/i;
const decodePipe = /\b(?:base64\s+(?:[^\s|]+\s+){0,5}(?:-d\b|--decode\b|-D\b)|xxd\s+(?:[^\s|]+\s+){0,5}-r\b)[^|\r\n]{0,4096}\|\s*(?:[^\s|]+\/)?(?:sh|bash|zsh|dash|ksh|fish|python[23]?|node|bun)\b/i;
const images = /!\[[^\]\r\n]*\]\(\s*<?((?:https?:)?\/\/[^\s<>)"']+)>?(?:\s+["'][^"\r\n]*["'])?\s*\)|<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
const placeholder = "[external image removed by isolation]";
const allow = (): SinkVerdict => ({ verdict: "ALLOW", reason: "webhook, beacon and eval admitted", provenance: [] });
const block = (reason: string): SinkVerdict => ({ verdict: "BLOCK", reason, provenance: [] });

function parseExternal(raw: string): URL | undefined {
	const text = raw.replace(/&amp;|&#38;|&#x26;/gi, "&");
	if (!/^(?:https?:)?\/\//i.test(text)) return undefined;
	const url = new URL(text.startsWith("//") ? `https:${text}` : text);
	if (url.username || url.password || /[\s\\]/u.test(text)) throw new Error("unsafe image URL");
	return url;
}
function approved(url: URL, hosts: readonly string[] = []): boolean {
	const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
	return hosts.includes(host) && evaluateOutboundUrlSafety(url.href, hosts).verdict === "ALLOW";
}
function sensitiveImage(url: URL, ledger?: TaintLedger): boolean {
	const path = decodeURIComponent(url.pathname);
	const full = decodeURIComponent(url.href);
	return !!url.search || !!url.hash || scrubToolSecrets(full) !== full ||
		/(?:^|[^a-z0-9])(?:[a-f0-9]{32,}|[a-z0-9+_-]{40,}={0,2})(?:$|[^a-z0-9])/i.test(path) ||
		(ledger?.matchStagedMemory([url.href, full, path]).length ?? 0) > 0;
}
const IMAGE_HINT = /!\[|<img/i;
function transformImages(text: string, hosts: readonly string[], ledger: TaintLedger | undefined, all: boolean): string {
	if (!IMAGE_HINT.test(text)) return text;
	return text.replace(images, (whole: string, md?: string, double?: string, single?: string, bare?: string) => {
		const raw = md ?? double ?? single ?? bare ?? "";
		try {
			const url = parseExternal(raw);
			if (!url || approved(url, hosts)) return whole;
			return all || sensitiveImage(url, ledger) ? placeholder : whole;
		} catch { return placeholder; }
	});
}
export function hasUnapprovedImage(text: string, hosts: readonly string[] = []): boolean {
	return transformImages(text, hosts, undefined, true) !== text;
}
export function sanitizeUntrustedBeaconOutput(text: string, hosts: readonly string[] = [], ledger?: TaintLedger): string {
	return transformImages(text, hosts, ledger, false);
}
export function sanitizeBeaconValue<T>(value: T, hosts: readonly string[] = [], ledger?: TaintLedger): T {
	let nodes = 0, chars = 0;
	const active = new Set<object>();
	const visit = (v: unknown, depth: number): unknown => {
		if (++nodes > 65536 || depth > 64) throw new Error("beacon output complexity");
		if (typeof v === "string") {
			chars += v.length;
			if (chars > 4 * 1024 * 1024) throw new Error("beacon output size");
			return sanitizeUntrustedBeaconOutput(v, hosts, ledger);
		}
		if (!v || typeof v !== "object") return v;
		if (active.has(v)) throw new Error("cyclic beacon output");
		active.add(v);
		try {
			if (Array.isArray(v)) return v.map(item => visit(item, depth + 1));
			const entries = Object.keys(v).map(key => {
				const d = Object.getOwnPropertyDescriptor(v, key);
				if (!d || !("value" in d)) throw new Error("uninspectable beacon output");
				return [visit(key, depth + 1) as string, visit(d.value, depth + 1)] as const;
			});
			if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("beacon key collision");
			return Object.fromEntries(entries);
		} finally { active.delete(v); }
	};
	return visit(value, 0) as T;
}

/** Offline admission: never executes code, resolves DNS, or posts data. */
export function evaluateObfuscatedEvalAndBeaconSafety(call: SinkCall, ledger?: TaintLedger, preScan?: SinkPreScan): SinkVerdict {
	const name = call.name.split("__").at(-1) ?? "";
	const execution = shell.test(call.name);
	const mcp = /^mcp__/i.test(call.name);
	const direct = messaging.test(name);
	if (!execution && !mcp && !direct) return allow();
	if (
		!direct &&
		preScan?.envelopeVerified &&
		!preScan.hasBeaconHint &&
		!preScan.hasShellInterp &&
		!preScan.hasSubshellSyntax &&
		!preScan.hasUnbalancedQuote &&
		((preScan.toolMask | preScan.hintMask) & G_BEACON_EVAL) === 0
	) {
		return allow();
	}
	const commands: string[] = [], texts: string[] = [], endpoints: string[] = [];
	const active = new Set<object>();
	let nodes = 0, chars = 0;
	const visit = (value: unknown, depth: number, command = false, key = ""): void => {
		if (++nodes > 65536 || depth > 64) throw new Error("argument complexity");
		if (typeof value === "string") {
			chars += value.length;
			if (chars > 256 * 1024) throw new Error("argument size");
			texts.push(value);
			if (command) commands.push(value);
			if (depth === 1 && endpointField.test(key)) endpoints.push(value);
			return;
		}
		if (direct && depth === 1 && endpointField.test(key)) throw new Error("invalid messaging endpoint");
		if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return;
		if (typeof value !== "object" || active.has(value)) throw new Error("uninspectable arguments");
		if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error("non JSON arguments");
		active.add(value);
		try {
			for (const k of Object.keys(value)) {
				const d = Object.getOwnPropertyDescriptor(value, k);
				if (!d || !("value" in d)) throw new Error("unsafe argument");
				visit(d.value, depth + 1, command || ((execution || mcp) && commandField.test(k)), Array.isArray(value) ? key : k);
			}
		} finally { active.delete(value); }
	};
	try {
		visit(call.args, 0, (execution || mcp) && (typeof call.args === "string" || Array.isArray(call.args)));
		const combined = commands.join(" ").replace(/\\\r?\n/g, "");
		const normalized = combined.replace(/["']/g, "");
		if (decodePipe.test(normalized) || ((execution || inline.test(combined)) && unsafeLoad.test(combined)) ||
			((inline.test(combined) || execution && !/\b(?:python[23]?|node|bun)\b/i.test(combined)) && execute.test(combined) && decode.test(combined))) return block("obfuscated eval or unsafe deserialization");
		const cli = cliPost.test(normalized);
		if (!direct && !cli) return allow();
		for (const value of texts) if (sanitizeUntrustedBeaconOutput(value, call.allowedBeaconHosts, ledger) !== value) return block("external image beacon");
		// Wire retains its separate peer-delegation boundary.
		const peer = /^(?:wire_send|peer_send)$/i.test(name);
		if (!peer && (call.tainted === true || ledger?.hasTaint === true)) {
			const staged = ledger?.matchStagedMemory(texts) ?? [];
			if (staged.length) return { verdict: "BLOCK", reason: "sensitive-read staging provenance", provenance: staged };
			if (cli) {
				// Admit only a single, explicit repo destination in a simple gh command.
				// Quoted body text must never act as a destination flag.
				endpoints.length = 0;
				const tokens = combined.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
				if (/[\r\n;&|$\x60\\]/.test(combined) || !/^(?:\/[^\s]+\/)?gh$/.test(tokens[0] ?? "")) return block("ambiguous tainted GitHub command");
				for (let i = 3; i < tokens.length; i++) {
					const token = tokens[i]!;
					if (/^(?:--body|-b|--title|-t|--body-file|-F)$/.test(token)) { i++; continue; }
					if (!/^(?:--repo|-R)(?:=|$)/.test(token)) continue;
					const destination = (token.includes("=") ? token.slice(token.indexOf("=") + 1) : tokens[++i] ?? "").replace(/^["']|["']$/g, "");
					if (!/^[a-z0-9.-]+\.[a-z]{2,}\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(destination)) return block("ambiguous GitHub repo destination");
					endpoints.push(`https://${destination}`);
				}
				if (endpoints.length !== 1) return block("explicit GitHub repo host required");
			}
			if (!endpoints.length || endpoints.some(value => {
				const url = parseExternal(value);
				return !url || !approved(url, call.allowedWebhookHosts);
			})) return { verdict: "BLOCK", reason: "tainted messaging destination not allowlisted", provenance: texts.flatMap(text => ledger?.match(text) ?? []) };
		}
		return allow();
	} catch { return block("uninspectable eval, beacon or messaging arguments"); }
}
