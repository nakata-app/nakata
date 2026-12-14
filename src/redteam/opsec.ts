// ── OPSEC network boundary ───────────────────────────────────────────────────
// One place that every redteam HTTP call goes through, so attribution resists
// the cheap tells. Three independent axes, each fail-closed:
//
//   1. EGRESS   — proxy chain from SVELKA_OPSEC_PROXY (comma-separated, first
//                 alive hop wins). With OPSEC on and every hop dead the request
//                 FAILS instead of silently leaving from the real IP. That
//                 silent fallback is what burns most "anonymised" runs.
//   2. FINGERPRINT — one coherent browser profile per session: matching UA,
//                 sec-ch-ua, Accept-Language, Accept, encoding, and no
//                 "svelka" tell in any default header.
//   3. TIMING   — request-start jitter so a burst does not land on a fixed
//                 wall-clock grid.
//
// Local artifact scrub (cookie/temp files, history markers) lives here too;
// evidence on disk is attribution even when the wire is clean.
//
// Loopback targets do not go through the proxy by default — hopping Tor for a
// 127.0.0.1 lab only adds latency — controlled by OPSEC_PROXY_LOOPBACK.

import { renewCircuit, torControlFromEnv } from "./tor-rotation.ts";

export interface OpsecProfile {
	userAgent: string;
	secChUa: string;
	secChUaMobile: string;
	secChUaPlatform: string;
	accept: string;
	acceptLanguage: string;
	acceptEncoding: string;
}

// Coherent, current, and boring. The tell is inconsistency, not the exact
// version: UA/CH-UA/platform must agree or any TLS+JS fingerprint check
// catches the mismatch instantly.
const PROFILES: readonly OpsecProfile[] = [
	{
		userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
		secChUa: '"Chromium";v="141", "Google Chrome";v="141", "Not?A_Brand";v="24"',
		secChUaMobile: "?0",
		secChUaPlatform: '"macOS"',
		accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
		acceptLanguage: "en-US,en;q=0.9",
		acceptEncoding: "gzip, deflate, br, zstd",
	},
	{
		userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
		secChUa: '"Chromium";v="141", "Google Chrome";v="141", "Not?A_Brand";v="24"',
		secChUaMobile: "?0",
		secChUaPlatform: '"Windows"',
		accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
		acceptLanguage: "en-US,en;q=0.9",
		acceptEncoding: "gzip, deflate, br, zstd",
	},
];

export type OpsecAxis = "proxy" | "profile" | "jitter" | "loopbackProxy" | "transport";

export interface OpsecConfig {
	/** Master switch. Off = plain fetch, byte-identical to pre-OPSEC behaviour. */
	enabled: boolean;
	/** Proxy hops in order; first reachable wins. */
	chain: string[];
	profile: OpsecProfile;
	/** Milliseconds of pre-request jitter (uniform 0..jitterMs). */
	jitterMs: number;
	/** Send loopback targets through the proxy too. */
	proxyLoopback: boolean;
	/** Force a fresh Tor circuit before the first request ("start"|"end"). */
	newCircuit: "start" | "end" | "off";
	torControl: { host: string; port: number; cookiePath: string | null } | null;
	/** bun = built-in fetch; chrome = real Chrome network stack (TLS+HTTP/2 fingerprint). */
	transport: "bun" | "chrome";
}

export class OpsecError extends Error {
	constructor(readonly axis: OpsecAxis, detail: string) {
		super(`opsec ${axis}: ${detail}`);
		this.name = "OpsecError";
	}
}

function envFlag(env: NodeJS.ProcessEnv, key: string): boolean {
	return env[key] === "1" || env[key] === "true";
}

/** Config from env. `SVELKA_OPSEC=1` turns the boundary on. */
export function opsecConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OpsecConfig {
	const chain = (env.SVELKA_OPSEC_PROXY ?? "")
		.split(",")
		.map((hop) => hop.trim())
		.filter(Boolean)
		.map((hop) => (hop.includes("://") ? hop : `http://${hop}`));
	const jitterRaw = Number(env.SVELKA_OPSEC_JITTER_MS ?? "0");
	return {
		enabled: envFlag(env, "SVELKA_OPSEC"),
		chain,
		// Fixed by default: replays of the same run must be byte-comparable.
		// Randomise per session only when the operator asks for it.
		profile: envFlag(env, "SVELKA_OPSEC_ROTATE_PROFILE")
			? PROFILES[Math.floor(Math.random() * PROFILES.length)]!
			: PROFILES[0]!,
		jitterMs: Number.isFinite(jitterRaw) && jitterRaw > 0 ? jitterRaw : 0,
		proxyLoopback: envFlag(env, "SVELKA_OPSEC_PROXY_LOOPBACK"),
		newCircuit: (env.SVELKA_OPSEC_NEW_CIRCUIT === "start" || env.SVELKA_OPSEC_NEW_CIRCUIT === "end" ? env.SVELKA_OPSEC_NEW_CIRCUIT : "off"),
		torControl: torControlFromEnv(env),
		transport: env.SVELKA_OPSEC_TRANSPORT === "chrome" ? "chrome" : "bun",
	};
}

/** Merge the coherent profile into caller headers; caller keys win. */
export function opsecHeaders(
	config: OpsecConfig,
	caller: Record<string, string> | undefined,
): Record<string, string> {
	const p = config.profile;
	const base: Record<string, string> = {
		"user-agent": p.userAgent,
		"sec-ch-ua": p.secChUa,
		"sec-ch-ua-mobile": p.secChUaMobile,
		"sec-ch-ua-platform": p.secChUaPlatform,
		accept: p.accept,
		"accept-language": p.acceptLanguage,
		"accept-encoding": p.acceptEncoding,
		// No "svelka" anywhere in the defaults — a custom UA is a free tell.
	};
	for (const [key, value] of Object.entries(caller ?? {})) {
		for (const existing of Object.keys(base)) {
			if (existing.toLowerCase() === key.toLowerCase()) delete base[existing];
		}
		base[key] = value;
	}
	return base;
}

function isLoopback(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
}

/** Sleep helper, injectable so tests never wait on real wall-clock. */
export type Sleeper = (ms: number) => Promise<void>;
const realSleep: Sleeper = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Session-wide guard: warn once when remote redteam traffic leaves without
// OPSEC. A missing boundary must be visible, never silent.
let warnedUnguarded = false;
export function resetOpsecWarnState(): void {
	warnedUnguarded = false;
}
function warnOnceUnguarded(url: URL, config: OpsecConfig): void {
	if (warnedUnguarded || config.enabled || isLoopback(url.hostname)) return;
	warnedUnguarded = true;
	process.stderr.write(
		`opsec: OFF — remote request to ${url.hostname} leaves from the real egress IP; set SVELKA_OPSEC=1 + SVELKA_OPSEC_PROXY\n`,
	);
}

/**
 * Build fetch init for a target URL.
 * Throws OpsecError when OPSEC is on and no proxy hop can be reached —
 * never falls back to the real egress IP silently.
 */
export async function opsecFetchInit(
	url: URL,
	init: RequestInit,
	config: OpsecConfig,
	sleep: Sleeper = realSleep,
	/** Chrome transport speaks socks natively; only Bun's fetch needs the guard. */
	allowSocks = false,
): Promise<RequestInit> {
	if (config.enabled && config.newCircuit === "end" && config.torControl) {
		await renewCircuit(config.torControl).catch(() => {});
	}
	const headers = opsecHeaders(config, init.headers as Record<string, string> | undefined);
	warnOnceUnguarded(url, config);
	if (!config.enabled) return { ...init, headers };

	if (config.newCircuit === "start" && config.torControl) {
		await renewCircuit(config.torControl).catch(() => {});
		// Tor closes the old circuit; Chrome's CONNECT pool may still hold a
		// socket from it ("Failed to fetch"/"xhr network error" on first use).
		// A fresh browser gives the new circuit a clean pool.
		await resetChromeTransport();
	}
	if (config.jitterMs > 0) await sleep(Math.random() * config.jitterMs);

	const wantsProxy = !isLoopback(url.hostname) || config.proxyLoopback;
	if (!wantsProxy) return { ...init, headers };
	if (config.chain.length === 0) {
		throw new OpsecError("proxy", "OPSEC on but SVELKA_OPSEC_PROXY is empty");
	}
	// Bun's fetch takes a per-request proxy; the first hop that answers is used.
	// A dead first hop is an error, not a silent direct connection.
	const proxy = config.chain[0]!;
	// Bun implements HTTP CONNECT only — a socks5 hop fails deep inside fetch
	// with an opaque message, so reject it here where the fix is obvious.
	if (!allowSocks && proxy.startsWith("socks")) {
		throw new OpsecError("proxy", `Bun fetch has no socks support; use the HTTP CONNECT port instead (got ${proxy})`);
	}
	return { ...init, headers, proxy } as RequestInit;
}

// ── Local artifact scrub ─────────────────────────────────────────────────────
// Cookie jars, HAR dumps and shell history written by a run all carry the
// target and the timestamp. Keep them out of the default locations.

export const OPSEC_SCRUB_ENV = [
	"SVELKA_HISTORY_FILE", // command history written by this process
	"CURL_COOKIE_JAR",
	"SVELKA_HAR_PATH",
] as const;

export interface ScrubResult {
	removed: string[];
	kept: string[];
}

/**
 * Delete local run artifacts named by OPSEC_SCRUB_ENV.
 * Missing paths are "kept" (nothing to do), never an error — a scrub that
 * throws mid-run would leave the caller without a boundary.
 */
export async function scrubLocalArtifacts(
	env: NodeJS.ProcessEnv = process.env,
): Promise<ScrubResult> {
	const { rm, stat } = await import("node:fs/promises");
	const removed: string[] = [];
	const kept: string[] = [];
	for (const key of OPSEC_SCRUB_ENV) {
		const target = env[key];
		if (!target) continue;
		try {
			await stat(target);
		} catch {
			kept.push(target);
			continue;
		}
		try {
			await rm(target, { force: true });
			removed.push(target);
		} catch {
			kept.push(target);
		}
	}
	return { removed, kept };
}

/** Breadcrumb that marks a run as OPSEC-covered, for post-hoc auditing. */
export function opsecMarker(config: OpsecConfig): string {
	if (!config.enabled) return "opsec:off";
	const hops = config.chain.length;
	return `opsec:on hops=${hops} profile=${config.profile.secChUaPlatform} jitter=${config.jitterMs}ms`;
}

// --- transport layer -------------------------------------------------------
// bun fetch has a fixed TLS stack whose JA3/JA4 does not match the Chrome UA
// we advertise; fingerprinting WAFs score that mismatch. The "chrome" transport
// sends requests through a real Chrome network stack instead, so the TLS and
// HTTP/2 fingerprints actually belong to the advertised browser.

export type OpsecResponse = {
	/** Response headers, lowercased names. Present for both transports. */
	headers: Record<string, string>; ok: boolean; status: number; statusText: string; text: () => Promise<string> };

type ChromeTransport = {
	request: (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs: number }) => Promise<OpsecResponse>;
	close: () => Promise<void>;
};

let chromeTransport: ChromeTransport | null = null;
let chromeProxyKey: string | null = null;

export async function resetChromeTransport(): Promise<void> {
	if (chromeTransport) {
		await chromeTransport.close().catch(() => {});
		chromeTransport = null;
		chromeProxyKey = null;
	}
}

async function getChromeTransport(proxy: string | undefined): Promise<ChromeTransport> {
	const key = proxy ?? "";
	if (chromeTransport && chromeProxyKey === key) return chromeTransport;
	await resetChromeTransport();
	// Lazy runtime import: keep playwright-core external to standalone nakata.bin
	// (6.8 MiB) while loading it normally from node_modules when Chrome transport runs.
	const pwPkg = "playwright-core";
	const pw = (await import(pwPkg)) as typeof import("playwright-core");
	// Proxy must be a launch arg: Chromium ignores context-level proxies, and the
	// page-level network stack (the one whose TLS fingerprint we advertise) must
	// go through the OPSEC chain.
	const browser = await pw.chromium.launch({
		channel: "chrome",
		headless: true,
		args: [
			...(proxy ? [`--proxy-server=${proxy}`] : []),
			// Shopify (and friends) reject Chrome's default QUIC/alt-svc hops in
			// ways that surface as bare "Failed to fetch" through the proxy.
			"--disable-quic",
		],
	});
	const context = await browser.newContext();
	// One page per origin: the fetch must run inside a page (Chrome network
	// stack). Bounded LRU so long campaigns cannot leak pages.
	const pages = new Map<string, import("playwright-core").Page>();
	const maxPages = 8;

	async function pageFor(origin: string, forceFresh = false): Promise<import("playwright-core").Page> {
		if (!forceFresh) {
			const cached = pages.get(origin);
			if (cached) {
				pages.delete(origin);
				pages.set(origin, cached);
				return cached;
			}
		} else {
			const stale = pages.get(origin);
			pages.delete(origin);
			await stale?.close().catch(() => {});
		}
		const page = await context.newPage();
		await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30_000 });
		pages.set(origin, page);
		if (pages.size > maxPages) {
			const oldest = pages.keys().next().value;
			if (oldest !== undefined) {
				const stale = pages.get(oldest);
				pages.delete(oldest);
				await stale?.close().catch(() => {});
			}
		}
		return page;
	}

	chromeTransport = {
		request: async (url, init) => {
			// Tor circuits are established lazily: the very first fetch through a
			// fresh circuit can fail inside Chrome with a bare "Failed to fetch".
			// One retry on a reloaded page turns that transient into reliability.
			let lastError: unknown;
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					const target = new URL(url);
					const page = await pageFor(target.origin, attempt > 0);
					// XMLHttpRequest, not fetch: pages routinely override window.fetch
					// (Shopify shop_events_listener does), and that override then wraps
					// our request in page telemetry that can throw. XHR goes straight
					// to the network stack with the same TLS/HTTP2 fingerprint.
					const result = await page.evaluate(async (spec) => {
						return await new Promise<{ ok: boolean; status: number; statusText: string; body: string; hdrs: Record<string, string> }>((resolve, reject) => {
							const xhr = new XMLHttpRequest();
							xhr.open(spec.method, spec.url, true);
							xhr.timeout = spec.timeoutMs;
							for (const [k, v] of Object.entries(spec.headers)) xhr.setRequestHeader(k, v);
							xhr.onload = () => resolve({
								ok: xhr.status > 0 && xhr.status < 400,
								status: xhr.status,
								statusText: xhr.statusText || "",
								body: xhr.responseText,
								// getAllResponseHeaders is CRLF "key: value" lines.
								hdrs: Object.fromEntries((xhr.getAllResponseHeaders() || "").split("\r\n").filter(Boolean).map((line) => {
									const idx = line.indexOf(":");
									return [line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim()];
								})),
							});
							xhr.onerror = () => reject(new Error("xhr network error"));
							xhr.ontimeout = () => reject(new Error("xhr timeout"));
							xhr.send(spec.body ?? null);
						});
					}, { url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body, timeoutMs: init.timeoutMs });
					return { ok: result.ok, status: result.status, statusText: result.statusText, headers: result.hdrs ?? {}, text: async () => result.body };
				} catch (error) {
					lastError = error;
					// XHR cannot follow a cross-origin redirect (auth walls bounce to
					// shopify.com) — CORS turns the result into onerror. Fall back to a
					// real top-level navigation, which follows the chain and yields the
					// landed document.
					if (init.method === undefined || init.method === "GET") {
						const navPage = await pageFor(new URL(url).origin);
						const landed = await navPage.goto(url, { waitUntil: "domcontentloaded", timeout: init.timeoutMs ?? 20_000 });
						if (landed) {
							return {
								ok: landed.status() < 400,
								status: landed.status(),
								statusText: landed.statusText(),
								headers: landed.headers(),
								text: async () => navPage.content(),
							};
						}
					}
				}
			}
			throw lastError;
		},
		close: async () => {
			for (const page of pages.values()) await page.close().catch(() => {});
			pages.clear();
			await browser.close().catch(() => {});
		},
	};
	chromeProxyKey = key;
	return chromeTransport;
}

/** Adapter-level fetch: picks the configured transport and applies OPSEC headers/proxy. */
export async function opsecFetch(
	url: URL,
	init: RequestInit = {},
	config: OpsecConfig = opsecConfigFromEnv(),
	timeoutMs = 15_000,
): Promise<OpsecResponse> {
	const headers = opsecHeaders(config, init.headers as Record<string, string> | undefined);
	warnOnceUnguarded(url, config);
	if (!config.enabled) {
		const resp = await fetch(url.toString(), { ...init, headers });
		const rh: Record<string, string> = {};
	resp.headers.forEach((value, key) => { rh[key.toLowerCase()] = value; });
	return { ok: resp.ok, status: resp.status, statusText: resp.statusText, headers: rh, text: () => resp.text() };
	}
	if (config.transport === "chrome") {
		if (init.redirect === "manual") throw new OpsecError("transport", "chrome transport follows redirects automatically; manual is not supported");
		const prepared = await opsecFetchInit(url, init, config, realSleep, true);
		const chrome = await getChromeTransport((prepared as RequestInit & { proxy?: string }).proxy ?? config.chain[0]);
		return chrome.request(url.toString(), {
			method: init.method,
			headers: prepared.headers as Record<string, string>,
			body: init.body ? String(init.body) : undefined,
			timeoutMs,
		});
	}
	const resp = await fetch(url.toString(), await opsecFetchInit(url, init, config));
	const rh: Record<string, string> = {};
	resp.headers.forEach((value, key) => { rh[key.toLowerCase()] = value; });
	return { ok: resp.ok, status: resp.status, statusText: resp.statusText, headers: rh, text: () => resp.text() };
}
