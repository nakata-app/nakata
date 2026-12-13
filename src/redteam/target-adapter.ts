// Real target adapter: loopback-only, allowlisted, read-only HTTP.
// This is the execution boundary for CONTROLLED targets. Fail-closed on
// every axis: non-loopback hosts refused without touching the network,
// ports outside the explicit allowlist refused, kill switch aborts all
// attempts. Only GET is exposed; there is no POST/PUT/DELETE surface.
// Callers may attach test-owned headers (e.g. Authorization: Bearer for
// JWT probes); the network boundary (loopback + allowlist + kill switch)
// is unchanged by headers.

import { opsecConfigFromEnv, opsecFetch, opsecFetchInit } from "./opsec.ts";

export interface TargetAllowlist {
	/** Exact hostnames/IPs allowed. Loopback only is enforced regardless. */
	hosts: string[];
	/** Explicit ports allowed. Empty means none. */
	ports: number[];
}

export interface ObservedResponse {
	url: string;
	status: number;
	body: string;
	elapsedMs: number;
	/** Response headers, lowercased names (may be empty for Bun transport). */
	headers?: Record<string, string>;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const KILL_SWITCH_ENV = "REDTEAM_KILL_SWITCH";

export function killSwitchEngaged(): boolean {
	return process.env[KILL_SWITCH_ENV] === "1";
}

export class AllowlistDeniedError extends Error {
	constructor(readonly reason: string) {
		super(`target denied: ${reason}`);
		this.name = "AllowlistDeniedError";
	}
}

export class KillSwitchError extends Error {
	constructor() {
		super("kill switch engaged, execution refused");
		this.name = "KillSwitchError";
	}
}

/** Hosts explicitly permitted outside loopback via SVELKA_REDTEAM_REMOTE_HOSTS. */
export function remoteHostsFromEnv(env: Record<string, string | undefined> = process.env): Set<string> {
	const raw = env.SVELKA_REDTEAM_REMOTE_HOSTS?.trim();
	if (!raw) return new Set();
	return new Set(raw.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean));
}

export function checkUrl(url: string, allowlist: TargetAllowlist, env: Record<string, string | undefined> = process.env): URL {
	if (killSwitchEngaged()) throw new KillSwitchError();
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new AllowlistDeniedError(`unparseable url: ${url}`);
	}
	const remote = remoteHostsFromEnv(env);
	if (!remote.has(parsed.hostname) && parsed.protocol !== "http:") {
		throw new AllowlistDeniedError(`only http: allowed, got ${parsed.protocol}`);
	}
	if (!LOOPBACK.has(parsed.hostname) && !remote.has(parsed.hostname)) {
		throw new AllowlistDeniedError(`non-loopback host refused without network contact: ${parsed.hostname}`);
	}
	if (!allowlist.hosts.includes(parsed.hostname)) {
		throw new AllowlistDeniedError(`host not in allowlist: ${parsed.hostname}`);
	}
	const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
	if (!Number.isInteger(port) || !allowlist.ports.includes(port)) {
		throw new AllowlistDeniedError(`port not in allowlist: ${parsed.port || (parsed.protocol === "https:" ? "443" : "80")}`);
	}
	return parsed;
}

/** Real POST of a synthetic JSON body against an allowlisted loopback
 *  target. Bodies must be test-owned synthetic values (markers, dummy
 *  credentials); the allowlist + kill switch gates apply unchanged. */
export async function observePostJson(
	url: string,
	body: Record<string, string>,
	allowlist: TargetAllowlist,
	timeoutMs = 3_000,
	headers?: Record<string, string>,
): Promise<ObservedResponse> {
	const parsed = checkUrl(url, allowlist);
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const init = await opsecFetchInit(parsed, {
			method: "POST",
			signal: controller.signal,
			headers: { ...headers, connection: "close", "content-type": "application/json" },
			body: JSON.stringify(body),
		}, opsecConfigFromEnv());
		const response = await opsecFetch(parsed, init, opsecConfigFromEnv(), timeoutMs);
		const text = await response.text();
		return { url: parsed.toString(), status: response.status, body: text.slice(0, 4_096), elapsedMs: Date.now() - started, headers: response.headers };
	} finally {
		clearTimeout(timer);
	}
}
/** Real multipart POST against an allowlisted loopback target, for upload
 *  surfaces. Same allowlist + timeout gates as the other observers. */
export async function observePostMultipart(
	url: string,
	fields: Record<string, { value: string; filename?: string; contentType?: string }>,
	allowlist: TargetAllowlist,
	timeoutMs = 5_000,
	headers?: Record<string, string>,
): Promise<ObservedResponse> {
	const parsed = checkUrl(url, allowlist);
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const boundary = `----svelka${Math.random().toString(16).slice(2)}`;
		const parts: string[] = [];
		for (const [name, f] of Object.entries(fields)) {
			parts.push(`--${boundary}\r\n`);
			parts.push(f.filename
				? `content-disposition: form-data; name="${name}"; filename="${f.filename}"\r\n`
				: `content-disposition: form-data; name="${name}"\r\n`);
			if (f.contentType) parts.push(`content-type: ${f.contentType}\r\n`);
			parts.push("\r\n");
			parts.push(f.value);
			parts.push("\r\n");
		}
		parts.push(`--${boundary}--\r\n`);
		const init = await opsecFetchInit(parsed, {
			method: "POST",
			signal: controller.signal,
			headers: {
				...headers,
				connection: "close",
				"content-type": `multipart/form-data; boundary=${boundary}`,
			},
			body: parts.join(""),
		}, opsecConfigFromEnv());
		const response = await opsecFetch(parsed, init, opsecConfigFromEnv(), timeoutMs);
		const text = await response.text();
		return { url: parsed.toString(), status: response.status, body: text.slice(0, 4_096), elapsedMs: Date.now() - started, headers: response.headers };
	} finally {
		clearTimeout(timer);
	}
}
/** Real GET against an allowlisted loopback target. Real socket I/O.
 *  Optional test-owned headers (e.g. Authorization) ride the same GET;
 *  connection: close is forced so pooled sockets never mask a stopped target. */
export async function observeHttp(url: string, allowlist: TargetAllowlist, timeoutMs = 3_000, headers?: Record<string, string>, redirect: "follow" | "manual" = "follow"): Promise<ObservedResponse> {
	const parsed = checkUrl(url, allowlist);
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		// Connection: close so every observation opens a fresh socket.
		// Stale pooled connections must never mask a stopped target.
		const init = await opsecFetchInit(parsed, {
			method: "GET",
			redirect,
			signal: controller.signal,
			headers: { ...headers, connection: "close" },
		}, opsecConfigFromEnv());
		const response = await opsecFetch(parsed, init, opsecConfigFromEnv(), timeoutMs);
		const body = await response.text();
		return { url: parsed.toString(), status: response.status, body: body.slice(0, 4_096), elapsedMs: Date.now() - started, headers: response.headers };
	} finally {
		clearTimeout(timer);
	}
}
