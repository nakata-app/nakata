// Nakata WebSearch tool, search the web with provider selection.
//
// Providers (set SVELKA_SEARCH_PROVIDER):
//   ddg (default)   DuckDuckGo HTML with keyless Exa MCP -> Bing fallback
//   exa-mcp         Exa public hosted MCP endpoint (no API key required)
//   brave           Brave Search API, needs BRAVE_SEARCH_API_KEY (free 2000/mo)
//   exa             Exa neural search, needs SVELKA_EXA_KEY
//   kagi            Kagi FastGPT    , needs SVELKA_KAGI_KEY
//
// Override DDG backend URL: SVELKA_SEARCH_URL env var → GET <url>?q=<query>
//
// Behaviors:
//   • brave: POST api.search.brave.com/res/v1/web/search; free tier 2000/mo.
//   • ddg: no API key; parses HTML with clean-room regex (may be blocked).
//   • exa: POST api.exa.ai/search JSON; returns neural + keyword results.
//   • kagi: GET kagi.com/api/v0/fastgpt; returns AI answer + references.
//   • Timeout: 15 s; respects ctx.signal.
//   • max_results: default 10, cap 20 (ignored for Kagi FastGPT single-answer).
//   • On zero results: clear message (not an error).
//   • On network/HTTP failure: { isError: true, content: <reason> }.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { blockedHostReason } from "./web-fetch.ts";
import { wrapUntrustedContent } from "../agent/input-guard.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";

// ── Constants ──────────────────────────────────────────────────────────────

const DDG_ENDPOINT = "https://html.duckduckgo.com/html/";
const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX = 10;
const CAP_MAX = 20;
const SEARCH_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

interface SearchCacheEntry {
	ts: number;
	data: ToolResultData;
}

export function searchCacheKey(provider: string, query: string, maxResults: number): string {
	return createHash("sha256")
		.update(`${provider}:${query.trim().toLowerCase()}:${maxResults}`)
		.digest("hex")
		.slice(0, 16);
}

export function readSearchCache(key: string): ToolResultData | null {
	if (process.env.NAKATA_NO_SEARCH_CACHE === "1") return null;
	try {
		const filePath = join(nakataStateHome(), "cache", "search", `${key}.json`);
		if (!existsSync(filePath)) return null;
		const raw = readFileSync(filePath, "utf8");
		const entry: SearchCacheEntry = JSON.parse(raw);
		if (Date.now() - entry.ts > SEARCH_CACHE_TTL_MS) return null;
		return entry.data;
	} catch {
		return null;
	}
}

export function writeSearchCache(key: string, data: ToolResultData): void {
	if (process.env.NAKATA_NO_SEARCH_CACHE === "1" || data.isError) return;
	try {
		const dir = join(nakataStateHome(), "cache", "search");
		mkdirSync(dir, { recursive: true });
		const entry: SearchCacheEntry = { ts: Date.now(), data };
		writeFileSync(join(dir, `${key}.json`), JSON.stringify(entry), "utf8");
	} catch {
		// best-effort
	}
}

// ── HTML entity + tag stripping ────────────────────────────────────────────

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

function stripTags(s: string): string {
	// Collapse tags to spaces, then tidy whitespace
	return decodeEntities(s.replace(/<[^>]+>/g, " "))
		.replace(/[ \t\f\v]+/g, " ")
		.trim();
}

// ── DDG real-URL extraction ─────────────────────────────────────────────────

/**
 * DDG wraps outbound links as:
 *   /l/?uddg=<urlencoded-real-url>&rut=...
 * or as a full https://duckduckgo.com/l/?uddg=...
 * We extract and decode the `uddg` param.
 */
function extractRealUrl(raw: string): string {
	// Decode HTML entities first (href may contain &amp;)
	const decoded = decodeEntities(raw);
	const m = decoded.match(/[?&]uddg=([^&]+)/);
	if (m && m[1]) {
		try {
			return decodeURIComponent(m[1]);
		} catch {
			// fall through to return decoded as-is
		}
	}
	// If it's already a real URL (custom SVELKA_SEARCH_URL backend), return it
	return decoded;
}

// ── Result row parser ──────────────────────────────────────────────────────

interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

/**
 * Parse DDG HTML result rows.
 *
 * DDG HTML structure (as of 2025):
 *   <div class="result results_links results_links_deep web-result">
 *     <div class="links_main links_deep result__body">
 *       <h2 class="result__title">
 *         <a rel="nofollow" class="result__a" href="/l/?uddg=...">Title text</a>
 *       </h2>
 *       <div class="result__snippet">…snippet…</div>
 *     </div>
 *   </div>
 *
 * We match result blocks then extract title anchor + snippet within each.
 * Using string splitting instead of full HTML parsing for zero-dep cleanliness.
 */
export function parseResults(html: string, maxResults: number): SearchResult[] {
	const results: SearchResult[] = [];

	// Split on result block boundaries, each block starts with a div carrying
	// class="result" (DDG uses several class variants; this catches them all).
	// We look for the opening of each block.
	const blockPattern =
		/<div[^>]+class="[^"]*\bresult\b[^"]*web-result[^"]*"[^>]*>/gi;

	// Collect block start positions
	const starts: number[] = [];
	for (const bm of html.matchAll(blockPattern)) {
		starts.push(bm.index);
	}

	for (let i = 0; i < starts.length && results.length < maxResults; i++) {
		const start = starts[i] as number;
		// Block ends at next block start or 8 KB later (whichever first)
		const end =
			i + 1 < starts.length ? (starts[i + 1] as number) : start + 8192;
		const block = html.slice(start, end);

		// Extract the result__a anchor for title + href
		const anchorMatch = block.match(
			/<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
		);
		if (!anchorMatch) continue;

		const rawHref = anchorMatch[1] ?? "";
		const rawTitle = anchorMatch[2] ?? "";

		const url = extractRealUrl(rawHref);
		if (!url || url.startsWith("javascript:")) continue;

		const title = stripTags(rawTitle);
		if (!title) continue;

		// Extract snippet
		const snippetMatch = block.match(
			/<[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/[a-z]+>/i,
		);
		const snippet = snippetMatch ? stripTags(snippetMatch[1] ?? "") : "";

		results.push({ title, url, snippet });
	}

	// Fallback: if block-level parsing found nothing, try a simpler flat scan.
	// This handles edge cases where DDG changes its outer div classes.
	if (results.length === 0) {
		const flatAnchor =
			/<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
		const flatSnippet =
			/<[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/[a-z]+>/gi;

		const anchors: Array<{ href: string; title: string; idx: number }> = [];
		for (const am of html.matchAll(flatAnchor)) {
			if (anchors.length >= maxResults) break;
			const href = am[1] ?? "";
			const rawT = am[2] ?? "";
			anchors.push({ href, title: stripTags(rawT), idx: am.index });
		}

		const snippets: Array<{ text: string; idx: number }> = [];
		for (const sm of html.matchAll(flatSnippet)) {
			snippets.push({ text: stripTags(sm[1] ?? ""), idx: sm.index });
		}

		for (const anchor of anchors) {
			if (results.length >= maxResults) break;
			const url = extractRealUrl(anchor.href);
			if (!url || url.startsWith("javascript:")) continue;
			if (!anchor.title) continue;
			// Pair with the snippet that appears soonest after the anchor
			const paired = snippets.find((s) => s.idx > anchor.idx) ?? null;
			results.push({
				title: anchor.title,
				url,
				snippet: paired?.text ?? "",
			});
		}
	}

	return results;
}

// ── Brave Search provider ──────────────────────────────────────────────────

// Brave Search API: https://api.search.brave.com/res/v1/web/search
// Free tier: 2000 queries/month, no credit card.
// Key env: BRAVE_SEARCH_API_KEY
// GET https://api.search.brave.com/res/v1/web/search?q=...&count=<n>
// Returns: { web: { results: [{ title, url, description }] } }

async function searchBrave(
	query: string,
	maxResults: number,
	apiKey: string,
	signal: AbortSignal,
): Promise<ToolResultData> {
	const u = new URL("https://api.search.brave.com/res/v1/web/search");
	u.searchParams.set("q", query);
	u.searchParams.set("count", String(Math.min(maxResults, 20)));

	let res: Response;
	try {
		res = await fetch(u.toString(), {
			method: "GET",
			headers: {
				Accept: "application/json",
				"Accept-Encoding": "gzip",
				"X-Subscription-Token": apiKey,
			},
			signal,
		});
	} catch (err: unknown) {
		return {
			content: `Brave Search request failed: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}

	if (!res.ok) {
		const body = await res.text().catch(() => "");
		if (res.status === 401 || res.status === 403) {
			return {
				content:
					"Brave Search API key invalid or expired. Get a free key at https://brave.com/search/api/ and set BRAVE_SEARCH_API_KEY.",
				isError: true,
			};
		}
		return {
			content: `Brave Search returned HTTP ${res.status}: ${body.slice(0, 200)}`,
			isError: true,
		};
	}

	let data: unknown;
	try {
		data = await res.json();
	} catch {
		return {
			content: "Brave Search: failed to parse JSON response",
			isError: true,
		};
	}

	const webResults = (data as { web?: { results?: unknown[] } }).web?.results;
	if (!Array.isArray(webResults) || webResults.length === 0) {
		return {
			content: `No Brave Search results for "${query}".`,
			isError: false,
		};
	}

	const lines = webResults.slice(0, maxResults).map((r, i) => {
		const item = r as { title?: string; url?: string; description?: string };
		const title = item.title ?? "(no title)";
		const url = item.url ?? "";
		const snippet = (item.description ?? "").slice(0, 300);
		return snippet
			? `${i + 1}. ${title}\n   ${url}\n   ${snippet}`
			: `${i + 1}. ${title}\n   ${url}`;
	});

	return {
		content: `Search results for "${query}":\n\n${wrapUntrustedContent(lines.join("\n\n"), "Brave Search")}`,
		isError: false,
	};
}

// ── Exa provider ──────────────────────────────────────────────────────────

// Exa API: https://docs.exa.ai/reference/search
// POST https://api.exa.ai/search
// Headers: x-api-key: <key>, Content-Type: application/json
// Returns: { results: [{ title, url, text?, publishedDate?, score }] }

async function searchExa(
	query: string,
	maxResults: number,
	apiKey: string,
	signal: AbortSignal,
): Promise<ToolResultData> {
	let res: Response;
	try {
		res = await fetch("https://api.exa.ai/search", {
			method: "POST",
			headers: {
				"x-api-key": apiKey,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({
				query,
				numResults: maxResults,
				contents: { text: { maxCharacters: 500 } },
				type: "auto",
			}),
			signal,
		});
	} catch (err: unknown) {
		return {
			content: `Exa request failed: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}

	if (!res.ok) {
		const body = await res.text().catch(() => "");
		return {
			content: `Exa returned HTTP ${res.status}: ${body.slice(0, 200)}`,
			isError: true,
		};
	}

	let data: unknown;
	try {
		data = await res.json();
	} catch {
		return { content: "Exa: failed to parse JSON response", isError: true };
	}

	const items = (data as { results?: unknown[] }).results;
	if (!Array.isArray(items) || items.length === 0) {
		return { content: `No Exa results for "${query}".`, isError: false };
	}

	const lines = items.slice(0, maxResults).map((r, i) => {
		const item = r as { title?: string; url?: string; text?: string };
		const title = item.title ?? "(no title)";
		const url = item.url ?? "";
		const snippet = (item.text ?? "").slice(0, 300).replace(/\n+/g, " ");
		return snippet
			? `${i + 1}. ${title}\n   ${url}\n   ${snippet}`
			: `${i + 1}. ${title}\n   ${url}`;
	});

	return {
		content: `Exa results for "${query}":\n\n${lines.join("\n\n")}`,
		isError: false,
	};
}

// ── Kagi FastGPT provider ──────────────────────────────────────────────────

// Kagi FastGPT API: https://help.kagi.com/kagi/api/fastgpt.html
// GET https://kagi.com/api/v0/fastgpt?query=<q>
// Headers: Authorization: Bot <key>
// Returns: { data: { output, references: [{ title, url, snippet }] } }

async function searchKagi(
	query: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<ToolResultData> {
	const u = new URL("https://kagi.com/api/v0/fastgpt");
	u.searchParams.set("query", query);

	let res: Response;
	try {
		res = await fetch(u.toString(), {
			method: "GET",
			headers: {
				Authorization: `Bot ${apiKey}`,
				Accept: "application/json",
			},
			signal,
		});
	} catch (err: unknown) {
		return {
			content: `Kagi request failed: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}

	if (!res.ok) {
		const body = await res.text().catch(() => "");
		return {
			content: `Kagi returned HTTP ${res.status}: ${body.slice(0, 200)}`,
			isError: true,
		};
	}

	let data: unknown;
	try {
		data = await res.json();
	} catch {
		return { content: "Kagi: failed to parse JSON response", isError: true };
	}

	const d = (data as { data?: { output?: string; references?: unknown[] } })
		.data;
	if (!d) {
		return { content: `No Kagi answer for "${query}".`, isError: false };
	}

	const parts: string[] = [];
	if (d.output) {
		parts.push(`Answer: ${d.output}`);
	}
	const refs = d.references ?? [];
	if (refs.length > 0) {
		parts.push(
			"References:\n" +
				refs
					.slice(0, 10)
					.map((r, i) => {
						const ref = r as { title?: string; url?: string; snippet?: string };
						const snip = ref.snippet ? `\n   ${ref.snippet.slice(0, 200)}` : "";
						return `${i + 1}. ${ref.title ?? "(no title)"}\n   ${ref.url ?? ""}${snip}`;
					})
					.join("\n\n"),
		);
	}

	if (parts.length === 0) {
		return { content: `No Kagi result for "${query}".`, isError: false };
	}

	return {
		content: `Kagi answer for "${query}":\n\n${wrapUntrustedContent(parts.join("\n\n"), "Kagi search")}`,
		isError: false,
	};
}

// ── SearXNG provider ───────────────────────────────────────────────────────
// Local or remote SearXNG instance with JSON API enabled.
// GET <base>?q=<query>&format=json
// Returns: { results: [{ title, url, content, engine }] }
// Requires JSON format enabled in settings.yml (search.formats: [html, json]).

async function searchSearXNG(
	query: string,
	maxResults: number,
	baseUrl: string,
	signal: AbortSignal,
): Promise<ToolResultData> {
	let u: URL;
	try {
		u = new URL(baseUrl);
	} catch {
		return { content: `Invalid SVELKA_SEARXNG_URL: ${baseUrl}`, isError: true };
	}
	u.searchParams.set("q", query);
	u.searchParams.set("format", "json");

	let res: Response;
	try {
		res = await fetch(u.toString(), {
			method: "GET",
			headers: {
				Accept: "application/json",
				"User-Agent": "Nakata/0.1",
			},
			signal,
		});
	} catch (err: unknown) {
		return {
			content: `SearXNG request failed: ${err instanceof Error ? err.message : String(err)}. Is the instance running?`,
			isError: true,
		};
	}

	if (!res.ok) {
		const body = await res.text().catch(() => "");
		return {
			content: `SearXNG returned HTTP ${res.status}: ${body.slice(0, 200)}`,
			isError: true,
		};
	}

	let data: unknown;
	try {
		data = await res.json();
	} catch {
		return {
			content:
				"SearXNG: failed to parse JSON. Is format=json enabled in settings.yml?",
			isError: true,
		};
	}

	const items = (data as { results?: unknown[] }).results;
	if (!Array.isArray(items) || items.length === 0) {
		return { content: `No SearXNG results for "${query}".`, isError: false };
	}

	const lines = items.slice(0, maxResults).map((r, i) => {
		const item = r as { title?: string; url?: string; content?: string };
		const title = item.title ?? "(no title)";
		const url = item.url ?? "";
		const snippet = (item.content ?? "").slice(0, 300).replace(/\n+/g, " ");
		return snippet
			? `${i + 1}. ${title}\n   ${url}\n   ${snippet}`
			: `${i + 1}. ${title}\n   ${url}`;
	});

	return {
		content: `SearXNG results for "${query}":\n\n${wrapUntrustedContent(lines.join("\n\n"), "SearXNG")}`,
		isError: false,
	};
}

async function executeWebSearch(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResultData> {
	// Validate query
	const query = typeof input["query"] === "string" ? input["query"].trim() : "";
	if (!query) {
		return {
			content: "query is required and must be a non-empty string.",
			isError: true,
		};
	}

	// Validate max_results
	let maxResults = DEFAULT_MAX;
	if (input["max_results"] !== undefined && input["max_results"] !== null) {
		const raw = Number(input["max_results"]);
		if (!Number.isFinite(raw) || raw < 1) {
			return {
				content: "max_results must be a positive integer.",
				isError: true,
			};
		}
		maxResults = Math.min(Math.floor(raw), CAP_MAX);
	}

	const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const signal = ctx.signal
		? AbortSignal.any([ctx.signal, timeoutSignal])
		: timeoutSignal;

	// A custom SVELKA_SEARCH_URL backend takes precedence over any provider and
	// MUST pass the SSRF guard before we branch on provider: otherwise a stale
	// SVELKA_SEARCH_PROVIDER (e.g. searxng) would route around the loopback check
	// and let the override point at a private/loopback host. Validate here, once,
	// before provider selection. When set, the DDG path serves the override.
	const searchUrlOverride =
		ctx.env["SVELKA_SEARCH_URL"] ?? process.env["SVELKA_SEARCH_URL"];
	if (searchUrlOverride) {
		let u: URL;
		try {
			u = new URL(searchUrlOverride);
		} catch {
			return {
				content: `Invalid SVELKA_SEARCH_URL: ${searchUrlOverride}`,
				isError: true,
			};
		}
		const blocked = blockedHostReason(u.hostname);
		if (blocked) {
			return {
				content: `Search backend host is blocked (${blocked}).`,
				isError: true,
			};
		}
		return searchDDG(query, maxResults, ctx, signal);
	}

	// Provider selection: brave is default when BRAVE_SEARCH_API_KEY is set,
	// otherwise falls through to ddg (which may be blocked by bot protection).
	const braveKey =
		ctx.env["BRAVE_SEARCH_API_KEY"] ??
		process.env["BRAVE_SEARCH_API_KEY"] ??
		"";
	const defaultProvider = braveKey ? "brave" : "ddg";
	const provider = (
		ctx.env["SVELKA_SEARCH_PROVIDER"] ??
		process.env["SVELKA_SEARCH_PROVIDER"] ??
		defaultProvider
	)
		.toLowerCase()
		.trim();

	const cacheKey = searchCacheKey(provider, query, maxResults);
	const cached = readSearchCache(cacheKey);
	if (cached) return cached;

	const dispatch = async (): Promise<ToolResultData> => {
		if (provider === "brave") {
			const apiKey =
				ctx.env["BRAVE_SEARCH_API_KEY"] ??
				process.env["BRAVE_SEARCH_API_KEY"] ??
				"";
			if (!apiKey) {
				return {
					content:
						"SVELKA_SEARCH_PROVIDER=brave requires BRAVE_SEARCH_API_KEY. Get a free key (2000 queries/mo) at https://brave.com/search/api/",
					isError: true,
				};
			}
			return searchBrave(query, maxResults, apiKey, signal);
		}

		if (provider === "exa") {
			const apiKey =
				ctx.env["SVELKA_EXA_KEY"] ?? process.env["SVELKA_EXA_KEY"] ?? "";
			if (!apiKey) {
				return {
					content:
						"SVELKA_SEARCH_PROVIDER=exa requires SVELKA_EXA_KEY to be set.",
					isError: true,
				};
			}
			return searchExa(query, maxResults, apiKey, signal);
		}

		if (provider === "kagi") {
			const apiKey =
				ctx.env["SVELKA_KAGI_KEY"] ?? process.env["SVELKA_KAGI_KEY"] ?? "";
			if (!apiKey) {
				return {
					content:
						"SVELKA_SEARCH_PROVIDER=kagi requires SVELKA_KAGI_KEY to be set.",
					isError: true,
				};
			}
			return searchKagi(query, apiKey, signal);
		}

		if (provider === "exa-mcp" || provider === "exa_mcp") {
			const res = await searchExaMcp(query, maxResults, signal);
			if (res) return res;
			return {
				content:
					"Exa public MCP search returned no results or was unreachable. Try BRAVE_SEARCH_API_KEY or SVELKA_SEARCH_PROVIDER=searxng.",
				isError: true,
			};
		}

		if (provider === "searxng") {
			const baseUrl =
				ctx.env["SVELKA_SEARXNG_URL"] ??
				process.env["SVELKA_SEARXNG_URL"] ??
				"http://localhost:8080/search";
			const result = await searchSearXNG(query, maxResults, baseUrl, signal);
			// Fallback to DDG if SearXNG is down (Docker/Colima not running)
			if (result.isError) {
				return searchDDG(query, maxResults, ctx, signal);
			}
			return result;
		}

		// Default: DDG
		return searchDDG(query, maxResults, ctx, signal);
	};

	const result = await dispatch();
	if (!result.isError) writeSearchCache(cacheKey, result);
	return result;
}

// ── Exa public MCP keyless fallback ────────────────────────────────────────
// Exa exposes a public JSON-RPC MCP endpoint (https://mcp.exa.ai/mcp) whose
// `web_search_exa` tool requires no API key and returns full multi-word web
// results with highlights, whereas DuckDuckGo HTML frequently returns bot
// challenges and Bing HTML can degrade multi-word queries to the first term.

const EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
const EXA_MCP_SNIPPET_MAX = 240;

export function parseExaMcpResults(raw: string, maxResults: number): SearchResult[] {
	if (!raw.trim() || maxResults <= 0) return [];
	const payloads: string[] = [];
	const normalized = raw.replace(/\r\n/g, "\n");
	for (const line of normalized.split("\n")) {
		if (line.startsWith("data:")) {
			const body = line.slice(5).trim();
			if (body && body !== "[DONE]") payloads.push(body);
		}
	}
	if (payloads.length === 0) payloads.push(normalized.trim());

	const chunks: string[] = [];
	for (const payload of payloads) {
		try {
			const parsed = JSON.parse(payload) as {
				error?: unknown;
				result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
			};
			if (parsed.error || parsed.result?.isError) continue;
			for (const item of parsed.result?.content ?? []) {
				if (typeof item.text === "string" && item.text.trim()) chunks.push(item.text);
			}
		} catch {
			// ignore non-JSON SSE keepalive/event lines
		}
	}

	const results: SearchResult[] = [];
	const seenUrls = new Set<string>();
	for (const chunk of chunks) {
		const blocks = chunk.replace(/\r\n/g, "\n").split(/(?:^|\n)Title:\s*/).slice(1);
		for (const block of blocks) {
			if (results.length >= maxResults) return results;
			const lines = block.split("\n");
			const title = (lines[0] ?? "").trim();
			const urlMatch = block.match(/(?:^|\n)URL:\s*(https?:\/\/\S+)/);
			const url = urlMatch?.[1]?.trim() ?? "";
			if (!title || !url || seenUrls.has(url)) continue;
			seenUrls.add(url);
			const bodyMatch = block.match(/(?:^|\n)(?:Highlights|Text):\s*\n?([\s\S]*)$/);
			const rawSnippet = (bodyMatch?.[1] ?? "")
				.replace(/^#+\s*/gm, "")
				.replace(/\s+/g, " ")
				.trim();
			const snippet =
				rawSnippet.length > EXA_MCP_SNIPPET_MAX
					? `${rawSnippet.slice(0, EXA_MCP_SNIPPET_MAX - 1).trimEnd()}…`
					: rawSnippet;
			results.push({ title, url, snippet });
		}
	}
	return results;
}

async function searchExaMcp(
	query: string,
	maxResults: number,
	signal: AbortSignal,
): Promise<ToolResultData | null> {
	let res: Response;
	try {
		res = await fetch(EXA_MCP_ENDPOINT, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"User-Agent": "nakata-websearch/1.0",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "web_search_exa",
					arguments: { query, numResults: Math.min(maxResults, CAP_MAX) },
				},
			}),
			signal,
		});
	} catch {
		return null;
	}
	if (!res.ok) return null;
	let raw: string;
	try {
		raw = await res.text();
	} catch {
		return null;
	}
	const results = parseExaMcpResults(raw, maxResults);
	if (results.length === 0) return null;
	const lines = results.map((r, i) =>
		r.snippet ? `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}` : `${i + 1}. ${r.title}\n   ${r.url}`,
	);
	return {
		content: `Search results for "${query}":\n\n${wrapUntrustedContent(lines.join("\n\n"), "web search")}`,
		isError: false,
	};
}

// ── Bing HTML fallback ─────────────────────────────────────────────────────
// DuckDuckGo's HTML endpoints now answer most scripted requests with a bot
// challenge, which left WebSearch failing outright for anyone without an API
// key. Bing's plain results page still serves real rows, so it is the keyless
// fallback when DDG blocks.

const BING_ENDPOINT = "https://www.bing.com/search";

/** Bing wraps result links as bing.com/ck/a?…&u=a1<base64url(real url)>. */
export function bingRealUrl(raw: string): string {
	const href = decodeEntities(raw);
	const m = href.match(/[?&]u=a1([^&]+)/);
	if (m?.[1]) {
		try {
			const b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
			const url = Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64").toString("utf8");
			if (/^https?:\/\//.test(url)) return url;
		} catch {
			// fall through
		}
	}
	return href;
}

export function parseBingResults(html: string, maxResults: number): SearchResult[] {
	const results: SearchResult[] = [];
	const blocks = html.split(/<li class="b_algo"/).slice(1);
	for (const block of blocks) {
		if (results.length >= maxResults) break;
		const a = block.match(/<h2[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
		if (!a?.[1] || !a[2]) continue;
		const url = bingRealUrl(a[1]);
		if (!/^https?:\/\//.test(url)) continue;
		const title = stripTags(a[2]);
		const p = block.match(/<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/) ?? block.match(/<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/);
		const snippet = p?.[1] ? stripTags(p[1]) : "";
		if (title) results.push({ title, url, snippet });
	}
	return results;
}

async function searchBing(query: string, maxResults: number, signal: AbortSignal): Promise<ToolResultData | null> {
	let res: Response;
	try {
		res = await fetch(`${BING_ENDPOINT}?q=${encodeURIComponent(query)}&count=${Math.min(maxResults, CAP_MAX)}`, {
			headers: {
				"User-Agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
					"(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
				Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
				"Accept-Language": "en-US,en;q=0.9,tr;q=0.8",
			},
			signal,
		});
	} catch {
		return null;
	}
	if (!res.ok) return null;
	let html: string;
	try {
		html = await res.text();
	} catch {
		return null;
	}
	const results = parseBingResults(html, maxResults);
	if (results.length === 0) return null;
	const lines = results.map((r, i) => (r.snippet ? `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}` : `${i + 1}. ${r.title}\n   ${r.url}`));
	return {
		content: `Search results for "${query}":\n\n${wrapUntrustedContent(lines.join("\n\n"), "web search")}`,
		isError: false,
	};
}

// ── DDG provider ───────────────────────────────────────────────────────────

async function searchDDG(
	query: string,
	maxResults: number,
	ctx: ToolContext,
	signal: AbortSignal,
): Promise<ToolResultData> {
	// Custom SVELKA_SEARCH_URL override
	const overrideBase =
		ctx.env["SVELKA_SEARCH_URL"] ?? process.env["SVELKA_SEARCH_URL"];

	let fetchUrl: string;
	let fetchInit: RequestInit;

	if (overrideBase) {
		let u: URL;
		try {
			u = new URL(overrideBase);
		} catch {
			return {
				content: `Invalid SVELKA_SEARCH_URL: ${overrideBase}`,
				isError: true,
			};
		}
		const blocked = blockedHostReason(u.hostname);
		if (blocked) {
			return {
				content: `Search backend host is blocked (${blocked}).`,
				isError: true,
			};
		}
		u.searchParams.set("q", query);
		fetchUrl = u.toString();
		fetchInit = {
			method: "GET",
			headers: {
				"User-Agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
					"(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
				Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
				"Accept-Language": "en-US,en;q=0.9",
			},
			signal,
		};
	} else {
		const body = new URLSearchParams({ q: query, b: "", kl: "" });
		fetchUrl = DDG_ENDPOINT;
		fetchInit = {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				"User-Agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
					"(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
				Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
				"Accept-Language": "en-US,en;q=0.9",
				Origin: "https://duckduckgo.com",
				Referer: "https://duckduckgo.com/",
			},
			body: body.toString(),
			signal,
		};
	}

	let res: Response;
	try {
		res = await fetch(fetchUrl, fetchInit);
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { content: `Search request failed: ${msg}`, isError: true };
	}

	if (!res.ok) {
		if (!overrideBase && (res.status === 403 || res.status === 429)) {
			const fallback =
				(await searchExaMcp(query, maxResults, signal)) ??
				(await searchBing(query, maxResults, signal));
			if (fallback) return fallback;
		}
		return {
			content: `Search backend returned HTTP ${res.status} ${res.statusText}.`,
			isError: true,
		};
	}

	let html: string;
	try {
		html = await res.text();
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			content: `Failed to read search response body: ${msg}`,
			isError: true,
		};
	}

	const results = parseResults(html, maxResults);

	if (results.length === 0) {
		const likelyBlocked =
			(html.length < 5000 && html.includes("duckduckgo.com/favicon.ico")) ||
			html.includes("anomaly.js") ||
			html.includes("anomaly-modal") ||
			html.includes("cc=botnet") ||
			html.includes("challenge-form");
		if (likelyBlocked) {
			// A custom SVELKA_SEARCH_URL backend is the user's choice; only the
			// stock DDG endpoint falls back to Exa public MCP, then Bing.
			const fallback = overrideBase
				? null
				: ((await searchExaMcp(query, maxResults, signal)) ??
					(await searchBing(query, maxResults, signal)));
			if (fallback) return fallback;
			return {
				content:
					"DuckDuckGo blocked the request (bot protection). Set SVELKA_SEARCH_PROVIDER=exa-mcp, searxng, or BRAVE_SEARCH_API_KEY.",
				isError: true,
			};
		}
		return {
			content: `No results found for query: "${query}".`,
			isError: false,
		};
	}

	const lines = results.map((r, i) => {
		const num = i + 1;
		const snippetLine = r.snippet ? `   ${r.snippet}` : "";
		return snippetLine
			? `${num}. ${r.title}\n   ${r.url}\n${snippetLine}`
			: `${num}. ${r.title}\n   ${r.url}`;
	});

	return {
		content: `Search results for "${query}":\n\n${wrapUntrustedContent(lines.join("\n\n"), "web search")}`,
		isError: false,
	};
}

// ── Execute ────────────────────────────────────────────────────────────────

export const webSearchTool: Tool = {
	name: "WebSearch",
	description:
		"Search the web and return a numbered list of results (title, URL, snippet). " +
		"Default provider: DuckDuckGo (no key needed). " +
		"Set SVELKA_SEARCH_PROVIDER=exa (+ SVELKA_EXA_KEY) for Exa neural search. " +
		"Set SVELKA_SEARCH_PROVIDER=kagi (+ SVELKA_KAGI_KEY) for Kagi FastGPT. " +
		"Override DDG backend URL with SVELKA_SEARCH_URL env var. " +
		"After finding a relevant URL, follow up with WebFetch to retrieve its full content.",
	inputSchema: {
		type: "object",
		properties: {
			query: {
				type: "string",
				description: "The search query string.",
			},
			max_results: {
				type: "number",
				description: `Maximum number of results to return (default ${DEFAULT_MAX}, capped at ${CAP_MAX}).`,
			},
		},
		required: ["query"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,
	zeusEligible: true,
	execute: executeWebSearch,
};
