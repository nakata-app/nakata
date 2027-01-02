// Nakata WebFetch tool, fetch a URL and return its content as text.
//
// Ported from svelka src/tools/web-fetch.ts, stripped of all
// TUI / zod / factory coupling. Uses only node built-ins +
// global fetch (Bun has it). Zero new npm deps.
//
// Behaviors:
//   • http/https only; rejects file://, non-http(s) schemes.
//   • SSRF guard: refuses localhost, 127.x, 169.254.x, private IPv4/IPv6,
//     link-local, unique-local, unless SVELKA_WEBFETCH_ALLOW_LOCAL=1.
//   • Manual redirect: same-host redirects followed (≤ 10 hops, SSRF-checked
//     each hop); cross-host redirect is reported, not followed.
//   • Content-type aware: non-text bodies are described, not dumped.
//   • Body capped at 10 MB; output capped at 100 k chars with a marker.
//   • Timeout: 30 s (via AbortSignal.timeout); respects ctx.signal too.
//   • HTML → readable text: strips <script>/<style>, converts headings/links/
//     bold/lists to markdown-ish text, decodes entities, collapses whitespace.
//
// `prompt`, when supplied, is surfaced as a hint appended to the output so
// the calling model can apply it, we stay provider-neutral (no sub-call).

import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { wrapUntrustedContent } from "../agent/input-guard.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";

// ── Constants ──────────────────────────────────────────────────────────────

const MAX_URL_LENGTH = 2000;
const MAX_CONTENT_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_OUTPUT_CHARS = 15_000;
const MAX_CACHED_FILE_CHARS = 2_000_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;

export function resolveWebFetchMaxChars(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.NAKATA_WEBFETCH_MAX_CHARS ?? env.SVELKA_WEBFETCH_MAX_CHARS);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_OUTPUT_CHARS;
}

const WEB_FETCH_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

interface WebFetchCacheEntry {
	ts: number;
	data: ToolResultData;
}

export function webFetchCacheKey(url: string, prompt?: string): string {
	return createHash("sha256")
		.update(url.trim().toLowerCase())
		.update("\0")
		.update((prompt ?? "").trim())
		.digest("hex")
		.slice(0, 16);
}

export function readWebFetchCache(key: string): ToolResultData | null {
	if (process.env.NAKATA_NO_WEB_CACHE === "1") return null;
	try {
		const filePath = join(nakataStateHome(), "cache", "web", `fetch-${key}.json`);
		if (!existsSync(filePath)) return null;
		const raw = readFileSync(filePath, "utf8");
		const entry: WebFetchCacheEntry = JSON.parse(raw);
		if (Date.now() - entry.ts > WEB_FETCH_CACHE_TTL_MS) return null;
		return entry.data;
	} catch {
		return null;
	}
}

export function writeWebFetchCache(key: string, data: ToolResultData): void {
	if (process.env.NAKATA_NO_WEB_CACHE === "1" || data.isError) return;
	try {
		const dir = join(nakataStateHome(), "cache", "web");
		mkdirSync(dir, { recursive: true });
		const entry: WebFetchCacheEntry = { ts: Date.now(), data };
		writeFileSync(join(dir, `fetch-${key}.json`), JSON.stringify(entry), "utf8");
	} catch {
		// best-effort
	}
}

// Slice a string to at most `max` UTF-16 code units WITHOUT splitting a
// surrogate pair. A naive s.slice(0, n) can cut an emoji / astral-plane CJK
// glyph in half, leaving a lone surrogate that serializes to U+FFFD (mojibake
// fed to the model). If the boundary lands between a high and low surrogate,
// step back one unit so the pair stays whole.
export function sliceCodeUnitsSafe(s: string, max: number): string {
	if (s.length <= max) return s;
	let end = max;
	const code = s.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1; // don't end on a high surrogate
	return s.slice(0, end);
}

// ── SSRF host guard ────────────────────────────────────────────────────────

function blockedIPv4(host: string): string | null {
	const o = host.split(".").map((p) => Number.parseInt(p, 10));
	if (o[0] === 127) return "loopback IPv4";
	if (o[0] === 10) return "private IPv4 (10/8)";
	if (o[0] === 192 && o[1] === 168) return "private IPv4 (192.168/16)";
	if (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
		return "private IPv4 (172.16/12)";
	if (o[0] === 169 && o[1] === 254)
		return "link-local / metadata IPv4 (169.254/16)";
	if (o[0] === 0) return "unspecified IPv4 (0.0.0.0)";
	return null;
}

function embeddedIPv4(host: string): string | null {
	const mapped = host.match(/^::ffff:(.+)$/);
	if (mapped) {
		const rest = mapped[1] as string;
		if (isIP(rest) === 4) return rest;
		const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
		if (hex) {
			const hi = Number.parseInt(hex[1] as string, 16);
			const lo = Number.parseInt(hex[2] as string, 16);
			return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
		}
		return null;
	}
	const compat = host.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
	if (compat && isIP(compat[1] as string) === 4) return compat[1] as string;
	return null;
}

/** Expand any IPv6 literal (incl. `::` compression and a trailing dotted-v4 tail)
 *  into 8 hextet numbers, or null if it isn't a valid IPv6. */
function expandIPv6(host: string): number[] | null {
	let h = host;
	const dotted = h.match(/(\d+\.\d+\.\d+\.\d+)$/);
	if (dotted) {
		const v4 = (dotted[1] as string).split(".").map((n) => Number.parseInt(n, 10));
		if (v4.some((n) => Number.isNaN(n) || n > 255)) return null;
		const hi = (((v4[0] as number) << 8) | (v4[1] as number)).toString(16);
		const lo = (((v4[2] as number) << 8) | (v4[3] as number)).toString(16);
		h = `${h.slice(0, dotted.index)}${hi}:${lo}`;
	}
	const parts = h.split("::");
	if (parts.length > 2) return null;
	const head = parts[0] ? parts[0].split(":") : [];
	const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
	if (parts.length === 1 && head.length !== 8) return null;
	const missing = 8 - head.length - tail.length;
	if (parts.length === 2 && missing < 1) return null;
	const hextets = [
		...head,
		...(parts.length === 2 ? Array<string>(missing).fill("0") : []),
		...tail,
	];
	if (hextets.length !== 8) return null;
	const nums = hextets.map((x) => Number.parseInt(x || "0", 16));
	if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
	return nums;
}

/** The embedded IPv4 of an IPv4-mapped (`::ffff:…`) or -compatible (`::…`) IPv6,
 *  in ANY notation (compressed or fully expanded), else null. */
function mappedV4FromIPv6(host: string): string | null {
	const x = expandIPv6(host);
	if (!x) return null;
	if (x[0] || x[1] || x[2] || x[3] || x[4]) return null;
	if (x[5] !== 0xffff && x[5] !== 0) return null; // mapped (ffff) or compat (0)
	const h6 = x[6] as number;
	const h7 = x[7] as number;
	return `${(h6 >> 8) & 255}.${h6 & 255}.${(h7 >> 8) & 255}.${h7 & 255}`;
}

export function blockedHostReason(hostname: string): string | null {
	if (process.env.SVELKA_WEBFETCH_ALLOW_LOCAL) return null;

	let host = hostname.toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);

	if (host === "localhost" || host.endsWith(".localhost")) return "loopback host";
	// Cloud metadata hostname (resolves to 169.254.169.254 on the cloud), block
	// by name too, so it's refused even where it doesn't currently resolve.
	if (host === "metadata.google.internal") return "cloud metadata host";

	const ipKind = isIP(host);
	if (ipKind === 4) return blockedIPv4(host);
	if (ipKind === 6) {
		if (host === "::1") return "loopback IPv6";
		if (host === "::") return "unspecified IPv6";
		// IPv4-mapped/-compatible IPv6 in ANY notation (compressed `::ffff:127.0.0.1`
		// OR fully expanded `0:0:0:0:0:ffff:7f00:1`), check the embedded v4.
		const v4 = mappedV4FromIPv6(host) ?? embeddedIPv4(host);
		if (v4) return blockedIPv4(v4);
		const x = expandIPv6(host);
		if (x) {
			const h0 = x[0] as number;
			// NAT64 64:ff9b::/96, low 32 bits are a v4 the gateway routes to.
			if (h0 === 0x64 && x[1] === 0xff9b && !x[2] && !x[3] && !x[4] && !x[5]) {
				const lo = `${((x[6] as number) >> 8) & 255}.${(x[6] as number) & 255}.${((x[7] as number) >> 8) & 255}.${(x[7] as number) & 255}`;
				const r = blockedIPv4(lo);
				return r ? `NAT64 → ${r}` : null;
			}
			if ((h0 & 0xfe00) === 0xfc00) return "unique-local IPv6 (fc00::/7)";
			if ((h0 & 0xffc0) === 0xfe80) return "link-local IPv6 (fe80::/10)";
			if ((h0 & 0xffc0) === 0xfec0) return "site-local IPv6 (deprecated)";
			if ((h0 & 0xff00) === 0xff00) return "multicast IPv6";
		}
		return null;
	}
	return null;
}

// IP-obfuscation host forms the OS resolver accepts but isIP() rejects, decimal
// (2130706433), hex (0x7f000001), short (127.1). A real DNS name is never an
// all-numeric/hex token, so these are treated as suspicious.
function looksNumericHost(host: string): boolean {
	return /^(?:0x[0-9a-f]+|\d+)$/i.test(host) || /^\d+(?:\.\d+){1,2}$/.test(host);
}

/**
 * Async SSRF guard: the sync literal checks PLUS DNS resolution. The literal
 * check alone inspects the hostname string, so a name that RESOLVES to an
 * internal address (`metadata.google.internal`, `127.0.0.1.nip.io`) or a numeric
 * obfuscation of one slipped through. This resolves the host and re-runs the
 * literal IP check on every resolved address. (Residual: DNS rebinding, a host
 * that flips to an internal IP on a later lookup, is not defeated without
 * pinning the connection IP; tracked as a follow-up.)
 */
export async function resolvedHostBlockedReason(
	hostname: string,
): Promise<string | null> {
	const sync = blockedHostReason(hostname);
	if (sync) return sync;
	if (process.env.SVELKA_WEBFETCH_ALLOW_LOCAL) return null;

	let host = hostname.toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	if (isIP(host)) return null; // a canonical literal IP already passed above

	const numeric = looksNumericHost(host);
	let addrs: { address: string; family: number }[];
	try {
		addrs = await lookup(host, { all: true });
	} catch {
		return numeric ? "non-canonical numeric host (does not resolve)" : null;
	}
	for (const a of addrs) {
		if (blockedHostReason(a.address)) {
			return `resolves to a blocked address (${a.address})`;
		}
	}
	return null;
}

// ── Redirect safety ────────────────────────────────────────────────────────

function stripWww(host: string): string {
	return host.replace(/^www\./i, "");
}

export function isPermittedRedirect(originalUrl: string, redirectUrl: string): boolean {
	try {
		const o = new URL(originalUrl);
		const r = new URL(redirectUrl);
		if (r.protocol !== o.protocol) return false;
		if (r.port !== o.port) return false;
		if (r.username || r.password) return false;
		return stripWww(r.hostname) === stripWww(o.hostname);
	} catch {
		return false;
	}
}

// ── HTML → text ────────────────────────────────────────────────────────────

function decodeEntities(s: string): string {
	return s
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#0*39;|&apos;/g, "'")
		.replace(/&mdash;/g, "\u2014")
		.replace(/&ndash;/g, "\u2013")
		.replace(/&hellip;/g, "…")
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h) =>
			String.fromCodePoint(Number.parseInt(h, 16)),
		)
		.replace(/&#(\d+);/g, (_, d) =>
			String.fromCodePoint(Number.parseInt(d, 10)),
		);
}

function lastIndexOfAsciiTagClose(
	haystack: string,
	needleLower: string,
	lastSlashClose: number,
): number {
	if (lastSlashClose < 0) return -1;
	const nLen = needleLower.length;
	const exact = haystack.lastIndexOf(needleLower);
	const minPos = exact >= 0 ? exact + 1 : 0;
	let pos = Math.min(lastSlashClose, haystack.length - nLen);
	while (pos >= minPos) {
		const idx = haystack.lastIndexOf("</", pos);
		if (idx < minPos) break;
		if (idx + nLen <= haystack.length) {
			let match = true;
			for (let j = 2; j < nLen; j++) {
				let c = haystack.charCodeAt(idx + j);
				if (c >= 65 && c <= 90) c += 32;
				if (c !== needleLower.charCodeAt(j)) {
					match = false;
					break;
				}
			}
			if (match) return idx;
		}
		pos = idx - 1;
	}
	return exact;
}

function lastEndOfAsciiCloser(
	haystack: string,
	needleLower: string,
	lastSlashClose: number,
): number {
	const idx = lastIndexOfAsciiTagClose(haystack, needleLower, lastSlashClose);
	return idx < 0 ? -1 : idx + needleLower.length;
}

function lastEndOfHeadingClose(
	haystack: string,
	lastSlashClose: number,
): number {
	if (lastSlashClose < 0) return -1;
	let pos = Math.min(lastSlashClose, haystack.length - 5);
	while (pos >= 0) {
		const idx = haystack.lastIndexOf("</", pos);
		if (idx < 0) break;
		if (
			idx + 5 <= haystack.length &&
			(haystack.charCodeAt(idx + 2) | 32) === 104 &&
			haystack.charCodeAt(idx + 3) >= 49 &&
			haystack.charCodeAt(idx + 3) <= 54 &&
			haystack.charCodeAt(idx + 4) === 62
		) {
			return idx + 5;
		}
		pos = idx - 1;
	}
	return -1;
}

function replaceBounded(
	s: string,
	endIdx: number,
	regex: RegExp,
	replacer: string | ((...args: string[]) => string),
): string {
	if (endIdx < 0) return s;
	const head = endIdx === s.length ? s : s.slice(0, endIdx);
	const replaced =
		typeof replacer === "string"
			? head.replace(regex, replacer)
			: head.replace(regex, replacer);
	return endIdx === s.length ? replaced : replaced + s.slice(endIdx);
}

export function htmlToText(html: string): string {
	let s = html;
	let lastSlash = s.lastIndexOf("</");
	if (lastSlash >= 0) {
		s = replaceBounded(
			s,
			lastEndOfAsciiCloser(s, "</script>", lastSlash),
			/<script[^>]*>[\s\S]*?<\/script>/gi,
			"",
		);
		s = replaceBounded(
			s,
			lastEndOfAsciiCloser(s, "</style>", lastSlash),
			/<style[^>]*>[\s\S]*?<\/style>/gi,
			"",
		);
		s = replaceBounded(
			s,
			lastEndOfAsciiCloser(s, "</noscript>", lastSlash),
			/<noscript[^>]*>[\s\S]*?<\/noscript>/gi,
			"",
		);
		s = replaceBounded(
			s,
			lastEndOfAsciiCloser(s, "</head>", lastSlash),
			/<head[^>]*>[\s\S]*?<\/head>/gi,
			"",
		);
	}
	const commentIdx = s.lastIndexOf("-->");
	s = replaceBounded(
		s,
		commentIdx < 0 ? -1 : commentIdx + 3,
		/<!--[\s\S]*?-->/g,
		"",
	);

	lastSlash = s.lastIndexOf("</");
	if (lastSlash >= 0) {
		// Headings → markdown
		s = replaceBounded(
			s,
			lastEndOfHeadingClose(s, lastSlash),
			/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
			(_, lvl, inner) => {
				const n = Number.parseInt(lvl, 10);
				return `\n\n${"#".repeat(n)} ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`;
			},
		);
		// Links → [text](href)
		s = replaceBounded(
			s,
			lastEndOfAsciiCloser(s, "</a>", lastSlash),
			/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
			(_, href, text) => {
				const t = text.replace(/<[^>]+>/g, " ").trim();
				return t ? `[${t}](${href})` : href;
			},
		);
		// Bold
		const boldEnd = Math.max(
			lastEndOfAsciiCloser(s, "</strong>", lastSlash),
			lastEndOfAsciiCloser(s, "</b>", lastSlash),
		);
		s = replaceBounded(
			s,
			boldEnd,
			/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi,
			(_, _t, inner) => `**${inner.replace(/<[^>]+>/g, " ").trim()}**`,
		);
		// List items
		s = replaceBounded(
			s,
			lastEndOfAsciiCloser(s, "</li>", lastSlash),
			/<li[^>]*>([\s\S]*?)<\/li>/gi,
			(_, inner) => `\n- ${inner.replace(/<[^>]+>/g, " ").trim()}`,
		);
	}
	// Block separators
	s = s
		.replace(/<\/(p|div|section|article|tr|h[1-6]|ul|ol|table)>/gi, "\n\n")
		.replace(/<br\s*\/?>/gi, "\n");

	// Strip remaining tags, decode entities, collapse whitespace
	s = decodeEntities(s.replace(/<[^>]+>/g, " "));
	s = s
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return s;
}

function isTextualContentType(ctype: string): boolean {
	if (!ctype) return true;
	return (
		ctype.includes("text/") ||
		ctype.includes("application/json") ||
		ctype.includes("application/xml") ||
		ctype.includes("+xml") ||
		ctype.includes("application/javascript")
	);
}

// ── Response processing ────────────────────────────────────────────────────

async function processResponse(
	res: Response,
	url: string,
	prompt: string | undefined,
): Promise<string> {
	if (!res.ok) {
		return `Error: HTTP ${res.status} ${res.statusText} for ${url}`;
	}
	const ctype = res.headers.get("content-type") ?? "";
	const clen = Number(res.headers.get("content-length") ?? "0");
	if (clen && clen > MAX_CONTENT_BYTES) {
		return `Error: content too large (${clen} bytes > ${MAX_CONTENT_BYTES} cap) for ${url}.`;
	}
	if (!isTextualContentType(ctype)) {
		return `Fetched ${url} (content-type: ${
			ctype || "unknown"
		}). Non-text content is not extracted.`;
	}

	// The response HEADERS may arrive while the connection is already dying;
	// res.text() reads the body stream and can throw mid-transfer (undici:
	// "The socket connection was closed unexpectedly.", ECONNRESET, ...).
	// That throw would otherwise escape executeWebFetch's try and surface as
	// an uncaught tool error. Turn stream-level failures into a tool error too.
	let body: string;
	try {
		body = await res.text();
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return `Error: connection closed while reading the response body from ${url} (${msg}).`;
	}
	// Cap by BYTES (matches the Content-Length check above and the constant
	// name). body.length counts UTF-16 code units, not bytes, so a multibyte
	// page would otherwise keep far more than the 10 MB cap implies. Only pay
	// for byteLength when the cheap code-unit count is already over the cap.
	if (body.length > MAX_CONTENT_BYTES && Buffer.byteLength(body, "utf8") > MAX_CONTENT_BYTES) {
		// UTF-8 uses >=1 byte per code unit, so byte cap => code-unit cap is a
		// safe upper bound; then trim surrogate-safely.
		body = sliceCodeUnitsSafe(body, MAX_CONTENT_BYTES);
	}

	const isHtml =
		ctype.includes("html") || /<html[\s>]|<!doctype html/i.test(body);
	let content = isHtml ? htmlToText(body) : body.trim();
	const maxOutputChars = resolveWebFetchMaxChars();
	if (content.length > maxOutputChars) {
		content = truncateAndCacheWebContent(content, url, maxOutputChars);
	}

	const hint = prompt
		? `\n\n---\n(Apply this to the content above: ${prompt})`
		: "";
	return `Content from ${url}:\n\n${content}${hint}`;
}

function cacheWebContentToDisk(content: string, url: string): string | null {
	try {
		const dir = join(nakataStateHome(), "cache", "web");
		mkdirSync(dir, { recursive: true });
		let hostSlug = "page";
		try {
			hostSlug = new URL(url).hostname.replace(/[^a-zA-Z0-9.-]/g, "_").slice(0, 48) || "page";
		} catch {
			// keep fallback slug
		}
		const hash = createHash("sha256").update(url).update("\0").update(content.slice(0, 4096)).digest("hex").slice(0, 10);
		const filePath = join(dir, `${hostSlug}-${hash}.txt`);
		const bounded = content.length > MAX_CACHED_FILE_CHARS ? sliceCodeUnitsSafe(content, MAX_CACHED_FILE_CHARS) : content;
		writeFileSync(filePath, bounded, "utf8");
		return filePath;
	} catch {
		return null;
	}
}

export function truncateAndCacheWebContent(
	content: string,
	url: string,
	maxOutputChars = resolveWebFetchMaxChars(),
): string {
	if (content.length <= maxOutputChars) return content;
	const savedPath = cacheWebContentToDisk(content, url);
	const headBudget = Math.max(1, Math.floor(maxOutputChars * 0.75));
	const tailBudget = Math.max(0, maxOutputChars - headBudget);

	let head = sliceCodeUnitsSafe(content, headBudget);
	const lastNewline = head.lastIndexOf("\n");
	if (lastNewline >= Math.floor(headBudget * 0.8)) {
		head = head.slice(0, lastNewline);
	}

	let tail = "";
	if (tailBudget > 0 && content.length > head.length) {
		const rawTailStart = Math.max(head.length, content.length - tailBudget);
		let tailStart = rawTailStart;
		const prevCode = content.charCodeAt(tailStart - 1);
		if (prevCode >= 0xd800 && prevCode <= 0xdbff) tailStart += 1;
		tail = content.slice(tailStart);
		const firstNewline = tail.indexOf("\n");
		if (firstNewline >= 0 && firstNewline <= Math.floor(tailBudget * 0.2)) {
			tail = tail.slice(firstNewline + 1);
		}
	}

	const omittedChars = Math.max(0, content.length - head.length - tail.length);
	const headEndLine = head.split("\n").length;
	const totalLines = content.split("\n").length;
	const tailLines = tail ? tail.split("\n").length : 0;
	const tailStartLine = Math.max(headEndLine + 1, totalLines - tailLines + 1);
	const pathHint = savedPath
		? ` Full text saved to ${savedPath} (use Read with offset=${headEndLine + 1} to inspect lines ${headEndLine + 1}-${ Math.max(headEndLine + 1, tailStartLine - 1)}).`
		: "";
	const marker = `\n\n[... ${omittedChars} chars omitted out of ${content.length} total (capped at ${maxOutputChars} chars).${pathHint} ...]\n\n`;
	return tail ? `${head}${marker}${tail}` : `${head}${marker.trimEnd()}`;
}

// ── Execute ────────────────────────────────────────────────────────────────

async function executeWebFetch(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResultData> {
	const url = typeof input["url"] === "string" ? input["url"].trim() : "";
	if (!url) {
		return { content: "url is required and must be a non-empty string.", isError: true };
	}

	const prompt =
		typeof input["prompt"] === "string" && input["prompt"].trim()
			? input["prompt"].trim()
			: undefined;

	if (url.length > MAX_URL_LENGTH) {
		return {
			content: `Error: URL too long (> ${MAX_URL_LENGTH} chars).`,
			isError: true,
		};
	}

	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { content: `Error: invalid URL "${url}".`, isError: true };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return {
			content: `Error: only http and https URLs are supported (got "${parsed.protocol}").`,
			isError: true,
		};
	}

	const cacheKey = webFetchCacheKey(url, prompt);
	const cached = readWebFetchCache(cacheKey);
	if (cached) return cached;

	// Combine caller's signal with our own timeout
	const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const signal =
		ctx.signal
			? AbortSignal.any([ctx.signal, timeoutSignal])
			: timeoutSignal;

	let current = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const u = new URL(current);
		const blocked = await resolvedHostBlockedReason(u.hostname);
		if (blocked) {
			return {
				content:
					`Error: refusing to fetch ${u.hostname} (${blocked}). ` +
					"Set SVELKA_WEBFETCH_ALLOW_LOCAL=1 to override.",
				isError: true,
			};
		}

		let res: Response;
		try {
			res = await fetch(current, {
				headers: {
					"User-Agent": "Nakata/1.0",
					Accept:
						"text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
				},
				redirect: "manual",
				signal,
			});
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			return { content: `Error fetching ${current}: ${msg}`, isError: true };
		}

		// Manual redirect: follow same-host, report cross-host
		if (res.status >= 300 && res.status < 400) {
			// Redirect bodies are never read; release the connection so each hop
			// does not leak an open socket.
			await res.body?.cancel().catch(() => {});
			const loc = res.headers.get("location");
			if (!loc) {
				return {
					content: `Error: redirect (HTTP ${res.status}) with no Location header.`,
					isError: true,
				};
			}
			let next: URL;
			try {
				next = new URL(loc, current);
			} catch {
				return {
					content: `Error: redirect to invalid URL "${loc}".`,
					isError: true,
				};
			}
			if (!isPermittedRedirect(current, next.href)) {
				const promptLine = prompt ? `\n- prompt: "${prompt}"` : "";
				return {
					content:
						`REDIRECT DETECTED: ${current} redirects to a different origin ` +
						"(host, protocol, port, or embedded credentials).\n" +
						`Redirect URL: ${next.href}\n` +
						"WebFetch does not follow cross-origin redirects automatically. " +
						"To proceed, call WebFetch again with these parameters:\n" +
						`- url: "${next.href}"${promptLine}`,
					isError: false,
				};
			}
			current = next.href;
			continue;
		}

		const text = await processResponse(res, current, prompt);
		const isError = !res.ok;
		// Spotlight successfully-fetched page content as untrusted data so embedded
		// instructions cannot drive the agent. Error bodies stay plain.
		const result: ToolResultData = {
			content: isError ? text : wrapUntrustedContent(text, current),
			isError: isError || undefined,
		};
		if (!result.isError) writeWebFetchCache(cacheKey, result);
		return result;
	}

	return {
		content: `Error: too many redirects (> ${MAX_REDIRECTS}) starting from ${url}.`,
		isError: true,
	};
}

// ── Tool export ────────────────────────────────────────────────────────────

export const webFetchTool: Tool = {
	name: "WebFetch",
	description:
		"IMPORTANT: WebFetch WILL FAIL for authenticated or private URLs. Before " +
		"using this tool, check if the URL points to an authenticated service " +
		"(e.g. Google Docs, Confluence, Jira, GitHub). If so, look for a " +
		"specialized MCP tool that provides authenticated access.\n\n" +
		"Fetch a URL (http/https only) and return its content as readable text. " +
		"Read-only. Follows same-host redirects (up to 10 hops); reports " +
		"cross-host redirects instead of following them (re-issue WebFetch with " +
		"the redirect URL). Private/loopback/metadata hosts are refused (SSRF guard). " +
		"HTML is converted to markdown-ish text; non-text content-types are described. " +
		"Output capped at 15 000 chars (75% head + 25% tail; full text saved to disk cache for Read).\n\n" +
		"Usage notes:\n" +
		"  - The URL must be fully formed (include https://).\n" +
		"  - For GitHub URLs, prefer the gh CLI via Bash (gh pr view, gh issue view, gh api).\n" +
		"  - If an MCP web-fetch tool is available, prefer it for fewer restrictions.",
	inputSchema: {
		type: "object",
		properties: {
			url: {
				type: "string",
				description: "The fully-formed http/https URL to fetch.",
			},
			prompt: {
				type: "string",
				description:
					"Optional instruction to apply to the fetched content " +
					"(e.g. 'extract the main article text', 'summarize the changelog'). " +
					"Surfaced as a hint appended to the result.",
			},
		},
		required: ["url"],
		additionalProperties: false,
	},
	// NOT readOnly: WebFetch performs outbound network egress and can carry data
	// in the URL/query string (an exfiltration vector). It must pass through the
	// permission gate like any side-effecting tool. Marking it readOnly made it
	// "always-permitted", which auto-approved it even in plan mode (read-only
	// exploration must not silently egress). readOnly means "no FS side-effects" -
	// the wrong gate for network egress.
	readOnly: false,
	concurrencySafe: true,
	zeusEligible: true,
	execute: executeWebFetch,
};
