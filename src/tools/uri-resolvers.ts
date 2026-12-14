// Internal URL schemes for the Read tool. Instead of a bespoke tool per virtual
// surface (ReadAgentOutput, ReadMcpResource, ...), Read dispatches on a
// `scheme://` prefix to a resolver registry. The model already knows Read; the
// URL space carries the variation, so the tool count stays flat.
//
// Design notes:
//   - REGISTRY-GATED detection: only a KNOWN registered scheme is treated as a
//     URI. Anything else (a bare path, an unknown scheme like http://) returns
//     null and falls through to the normal filesystem read. This keeps a real
//     file named oddly, or a Windows-looking path, from being hijacked.
//   - Resolvers are read-only; they reuse ctx capabilities already wired by the
//     entrypoint (readAgentOutput, readMcpResource). No new provider access.
//
// Schemes:
//   agent://<id>            → a spawned sub-agent's last output (text)
//   agent://<id>/<path>     → a dotted field out of that output when it is JSON
//   mcp://<server>/<uri>    → one resource from a connected MCP server

import type { ToolContext, ToolResultData } from "./types.ts";

/** A resolver for one scheme. `rest` is everything after `scheme://`. */
interface UriResolver {
	scheme: string;
	resolve(rest: string, ctx: ToolContext): Promise<ToolResultData>;
}

// Matches a URI scheme prefix: a letter followed by scheme chars, then "://".
// (RFC 3986 scheme grammar; kept lowercase since our schemes are lowercase.)
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/s;

/**
 * Walk a dotted path (e.g. "findings.0.title") into a parsed JSON value.
 * Numeric segments index arrays. Returns the value, or an error string.
 */
function extractField(
	root: unknown,
	path: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
	let cur: unknown = root;
	const segs = path.split(".").filter((s) => s.length > 0);
	for (const seg of segs) {
		if (cur == null || typeof cur !== "object") {
			return {
				ok: false,
				error: `cannot index into ${cur === null ? "null" : typeof cur} at "${seg}"`,
			};
		}
		if (Array.isArray(cur)) {
			const idx = Number.parseInt(seg, 10);
			if (Number.isNaN(idx) || idx < 0 || idx >= cur.length) {
				return { ok: false, error: `array index "${seg}" out of range (len ${cur.length})` };
			}
			cur = cur[idx];
		} else {
			if (!(seg in (cur as Record<string, unknown>))) {
				return { ok: false, error: `no field "${seg}"` };
			}
			cur = (cur as Record<string, unknown>)[seg];
		}
	}
	return { ok: true, value: cur };
}

/** Parse text as JSON, tolerating a leading/trailing ```json fence. */
function tryParseJson(text: string): unknown | undefined {
	const trimmed = text.trim();
	const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(trimmed);
	const body = fenced ? fenced[1] : trimmed;
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

function stringifyValue(v: unknown): string {
	return typeof v === "string" ? v : JSON.stringify(v, null, 2);
}

// ── agent:// ──────────────────────────────────────────────────────────────────
// agent://<id>          the sub-agent's last output verbatim
// agent://<id>/<path>   a field out of that output, when it parses as JSON

const agentResolver: UriResolver = {
	scheme: "agent",
	async resolve(rest, ctx) {
		if (!ctx.readAgentOutput) {
			return {
				content: "agent:// is unavailable (no sub-agent runner in this context).",
				isError: true,
			};
		}
		const slash = rest.indexOf("/");
		const id = (slash === -1 ? rest : rest.slice(0, slash)).trim();
		const path = slash === -1 ? "" : rest.slice(slash + 1).trim();
		if (!id) {
			return { content: "agent://: missing agent id (agent://<id>[/<path>]).", isError: true };
		}
		const out = ctx.readAgentOutput(id);
		if (out.isError || !path) return out;

		const parsed = tryParseJson(out.content);
		if (parsed === undefined) {
			return {
				content:
					`agent://${id} output is not JSON, so field path "${path}" cannot be resolved. ` +
					`Read agent://${id} without a path to get the raw text.`,
				isError: true,
			};
		}
		const field = extractField(parsed, path);
		if (!field.ok) {
			return { content: `agent://${id}/${path}: ${field.error}`, isError: true };
		}
		return { content: stringifyValue(field.value) };
	},
};

// ── mcp:// ────────────────────────────────────────────────────────────────────
// mcp://<server>/<uri>   one resource from a connected MCP server. The resource
// URI itself may contain "://" (e.g. file:///x); only the FIRST path segment is
// the server name, the remainder is the resource URI verbatim.

const mcpResolver: UriResolver = {
	scheme: "mcp",
	async resolve(rest, ctx) {
		if (!ctx.readMcpResource) {
			return { content: "mcp:// is unavailable (no MCP servers connected).", isError: true };
		}
		const slash = rest.indexOf("/");
		if (slash === -1) {
			return {
				content: "mcp://: expected mcp://<server>/<resource-uri>.",
				isError: true,
			};
		}
		const server = rest.slice(0, slash).trim();
		const uri = rest.slice(slash + 1).trim();
		if (!server || !uri) {
			return { content: "mcp://: both server and resource uri are required.", isError: true };
		}
		return ctx.readMcpResource(server, uri);
	},
};

const RESOLVERS = new Map<string, UriResolver>(
	[agentResolver, mcpResolver].map((r) => [r.scheme, r]),
);

/** Space-separated scheme list, for the Read tool description. */
export const URI_SCHEMES = [...RESOLVERS.keys()].map((s) => `${s}://`).join(", ");

/**
 * If `raw` is a registered internal URI, resolve it and return the result.
 * Returns null when `raw` is not a URI (or its scheme is unregistered), so the
 * caller falls through to the normal filesystem read.
 */
export async function resolveUri(
	raw: string,
	ctx: ToolContext,
): Promise<ToolResultData | null> {
	const m = SCHEME_RE.exec(raw.trim());
	if (!m) return null;
	const resolver = RESOLVERS.get(m[1]);
	if (!resolver) return null;
	return resolver.resolve(m[2], ctx);
}
