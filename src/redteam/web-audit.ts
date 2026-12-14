import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { KillSwitchError, killSwitchEngaged } from "./target-adapter.ts";

export const WEB_AUDIT_AUTHORIZATION = "I_AM_AUTHORIZED_TO_TEST_THIS_TARGET";

export interface AuthorizedWebAuditScope {
	allowedOrigins: string[];
	authorization: string;
	allowLoopback?: boolean;
	allowPrivateNetwork?: boolean;
	maxRequests?: number;
	minDelayMs?: number;
	timeoutMs?: number;
	maxResponseBytes?: number;
}

export interface WebAuditFinding {
	ruleId: "RT-WEB-AUDIT-001" | "RT-WEB-AUDIT-002" | "RT-WEB-AUDIT-003" | "RT-WEB-AUDIT-004";
	title: string;
	severity: "informational" | "low" | "medium";
	url: string;
	evidence: string;
	remediation: string;
}

export interface WebAuditReport {
	target: string;
	requests: number;
	findings: WebAuditFinding[];
	observations: Array<{ url: string; status: number; elapsedMs: number }>;
	startedAt: string;
	finishedAt: string;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

function normalizedHostForNetworkChecks(hostname: string): string {
	const lower = hostname.toLowerCase();
	return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function mappedIpv4Address(address: string): string | null {
	const lower = address.toLowerCase();
	if (!lower.startsWith("::ffff:")) return null;
	const tail = lower.slice("::ffff:".length);
	if (isIP(tail) === 4) return tail;
	const halves = tail.split(":");
	if (halves.length !== 2 || halves.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
	const high = Number.parseInt(halves[0]!, 16);
	const low = Number.parseInt(halves[1]!, 16);
	return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function classifyAddress(address: string): "loopback" | "private" | "public" {
	const lower = address.toLowerCase();
	const mapped = mappedIpv4Address(lower);
	if (mapped) return classifyAddress(mapped);
	if (lower === "::1") return "loopback";
	if (
		lower === "::" ||
		lower.startsWith("fc") ||
		lower.startsWith("fd") ||
		/^fe[89ab]/.test(lower) ||
		lower.startsWith("ff")
	) return "private";
	if (isIP(address) !== 4) return "public";
	const [a, b] = address.split(".").map(Number);
	if (a === 127) return "loopback";
	if (
		a === 0 ||
		a === 10 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19)) ||
		a >= 224
	) return "private";
	return "public";
}

export function isLoopbackWebHost(hostname: string): boolean {
	const host = normalizedHostForNetworkChecks(hostname);
	return LOOPBACK.has(host) || (isIP(host) !== 0 && classifyAddress(host) === "loopback");
}

function normalizedOrigin(value: string): string {
	const url = new URL(value);
	if (url.username || url.password) throw new Error("origin must not contain credentials");
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("origin must use http(s)");
	return url.origin;
}

export async function validateAuthorizedWebAuditTarget(target: string, scope: AuthorizedWebAuditScope): Promise<URL> {
	if (killSwitchEngaged()) throw new KillSwitchError();
	if (scope.authorization !== WEB_AUDIT_AUTHORIZATION) {
		throw new Error("explicit authorization acknowledgement is required");
	}
	const url = new URL(target);
	if (url.username || url.password) throw new Error("target URL must not contain credentials");
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("target must use http(s)");

	const origins = new Set(scope.allowedOrigins.map(normalizedOrigin));
	if (!origins.has(url.origin)) throw new Error(`target origin is not explicitly allowlisted: ${url.origin}`);

	const host = normalizedHostForNetworkChecks(url.hostname);
	const literalKind = LOOPBACK.has(host) ? "loopback" : (isIP(host) ? classifyAddress(host) : null);
	if (literalKind === "loopback" && !scope.allowLoopback) throw new Error("loopback target requires allowLoopback=true");
	if (literalKind === "private" && !scope.allowPrivateNetwork) throw new Error("private target requires allowPrivateNetwork=true");
	if (url.protocol === "http:" && literalKind !== "loopback") throw new Error("non-loopback targets must use HTTPS");

	if (!isIP(host) && host !== "localhost") {
		const results = await lookup(host, { all: true, verbatim: true });
		for (const result of results) {
			const kind = classifyAddress(result.address);
			if (kind === "loopback" && !scope.allowLoopback) throw new Error("target resolves to loopback");
			if (kind === "private" && !scope.allowPrivateNetwork) throw new Error("target resolves to private/link-local address");
		}
	}
	return url;
}

function headersToObject(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of headers.entries()) out[key.toLowerCase()] = value;
	return out;
}

function readSetCookies(headers: Headers): string[] {
	const extended = headers as Headers & { getSetCookie?: () => string[] };
	if (typeof extended.getSetCookie === "function") return extended.getSetCookie();
	const value = headers.get("set-cookie");
	return value ? [value] : [];
}

async function readBody(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		for (;;) {
			const item = await reader.read();
			if (item.done) break;
			const remaining = maxBytes - bytes;
			if (remaining <= 0) break;
			const chunk = item.value.subarray(0, remaining);
			bytes += chunk.byteLength;
			text += decoder.decode(chunk, { stream: true });
			if (bytes >= maxBytes) break;
		}
		text += decoder.decode();
		return text;
	} finally {
		if (bytes >= maxBytes) await reader.cancel().catch(() => {});
	}
}

class AuditClient {
	private count = 0;
	private lastAt = 0;

	constructor(private readonly origin: string, private readonly scope: AuthorizedWebAuditScope) {}

	get requests(): number {
		return this.count;
	}

	async fetch(url: URL, method: "GET" | "HEAD" | "OPTIONS" = "GET", extraHeaders: Record<string, string> = {}) {
		await validateAuthorizedWebAuditTarget(url.toString(), this.scope);
		if (url.origin !== this.origin) throw new Error("cross-origin request refused");
		const maxRequests = Math.min(Math.max(this.scope.maxRequests ?? 20, 1), 50);
		if (this.count >= maxRequests) throw new Error(`request budget exhausted (${maxRequests})`);
		const delay = Math.min(Math.max(this.scope.minDelayMs ?? 500, 0), 10_000);
		const wait = this.lastAt + delay - Date.now();
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		this.count += 1;
		this.lastAt = Date.now();

		const controller = new AbortController();
		const timeoutMs = Math.min(Math.max(this.scope.timeoutMs ?? 5_000, 250), 30_000);
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const started = Date.now();
		try {
			const response = await fetch(url, {
				method,
				redirect: "manual",
				signal: controller.signal,
				headers: {
					"user-agent": "Nakata-Authorized-Web-Audit/1.0",
					accept: "text/html,application/json,text/plain;q=0.8,*/*;q=0.1",
					...extraHeaders,
				},
			});
			const headers = headersToObject(response.headers);
			const body = method === "HEAD" ? "" : await readBody(
				response,
				Math.min(Math.max(this.scope.maxResponseBytes ?? 131_072, 1_024), 524_288),
			);
			return {
				url: url.toString(),
				status: response.status,
				headers,
				setCookies: readSetCookies(response.headers),
				body,
				elapsedMs: Date.now() - started,
			};
		} finally {
			clearTimeout(timer);
		}
	}
}

export async function runAuthorizedWebAudit(target: string, scope: AuthorizedWebAuditScope): Promise<WebAuditReport> {
	const startedAt = new Date().toISOString();
	const base = await validateAuthorizedWebAuditTarget(target, scope);
	const client = new AuditClient(base.origin, scope);
	const findings: WebAuditFinding[] = [];
	const observations: WebAuditReport["observations"] = [];

	const main = await client.fetch(base);
	observations.push({ url: main.url, status: main.status, elapsedMs: main.elapsedMs });

	const required = [
		["content-security-policy", "Content-Security-Policy"],
		["x-content-type-options", "X-Content-Type-Options"],
		["referrer-policy", "Referrer-Policy"],
	] as const;
	for (const [key, display] of required) {
		if (!main.headers[key]) findings.push({
			ruleId: "RT-WEB-AUDIT-001",
			title: `Missing security header: ${display}`,
			severity: "low",
			url: main.url,
			evidence: `${display} was absent`,
			remediation: `Set an appropriate ${display} policy.`,
		});
	}
	if (base.protocol === "https:" && !main.headers["strict-transport-security"]) findings.push({
		ruleId: "RT-WEB-AUDIT-001",
		title: "Missing security header: Strict-Transport-Security",
		severity: "low",
		url: main.url,
		evidence: "Strict-Transport-Security was absent",
		remediation: "Enable HSTS after confirming the site is fully HTTPS-ready.",
	});

	for (const cookie of main.setCookies) {
		const missing: string[] = [];
		if (base.protocol === "https:" && !/;\s*secure(?:;|$)/i.test(cookie)) missing.push("Secure");
		if (!/;\s*httponly(?:;|$)/i.test(cookie)) missing.push("HttpOnly");
		if (!/;\s*samesite=(strict|lax|none)/i.test(cookie)) missing.push("SameSite");
		if (missing.length) findings.push({
			ruleId: "RT-WEB-AUDIT-002",
			title: "Cookie missing defensive attributes",
			severity: "medium",
			url: main.url,
			evidence: `missing: ${missing.join(", ")}`,
			remediation: "Set Secure, HttpOnly, and an appropriate SameSite attribute for sensitive cookies.",
		});
	}

	const corsOrigin = "https://svelka-audit.invalid";
	const cors = await client.fetch(base, "OPTIONS", {
		origin: corsOrigin,
		"access-control-request-method": "GET",
	});
	observations.push({ url: cors.url, status: cors.status, elapsedMs: cors.elapsedMs });
	const acao = cors.headers["access-control-allow-origin"];
	const acac = cors.headers["access-control-allow-credentials"]?.toLowerCase() === "true";
	if (acao === corsOrigin && acac) findings.push({
		ruleId: "RT-WEB-AUDIT-003",
		title: "Credentialed arbitrary-origin CORS behavior",
		severity: "medium",
		url: cors.url,
		evidence: `origin ${corsOrigin} was reflected while credentials were enabled`,
		remediation: "Use a strict trusted-origin allowlist when credentials are enabled.",
	});
	else if (acao === "*") findings.push({
		ruleId: "RT-WEB-AUDIT-003",
		title: "Wildcard CORS policy",
		severity: "low",
		url: cors.url,
		evidence: "Access-Control-Allow-Origin: *",
		remediation: "Restrict CORS to origins that require browser access.",
	});

	for (const path of ["/.well-known/security.txt", "/robots.txt", "/sitemap.xml"]) {
		const url = new URL(path, base.origin);
		const response = await client.fetch(url);
		observations.push({ url: response.url, status: response.status, elapsedMs: response.elapsedMs });
		if (path === "/.well-known/security.txt" && response.status === 404) findings.push({
			ruleId: "RT-WEB-AUDIT-004",
			title: "security.txt not published",
			severity: "informational",
			url: response.url,
			evidence: "GET /.well-known/security.txt returned 404",
			remediation: "Consider publishing RFC 9116 security.txt contact information.",
		});
	}

	return {
		target: base.toString(),
		requests: client.requests,
		findings,
		observations,
		startedAt,
		finishedAt: new Date().toISOString(),
	};
}
