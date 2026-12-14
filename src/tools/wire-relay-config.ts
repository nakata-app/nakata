// Single source of truth for "which relay does Wire talk to". Every Wire
// operation (presence poll, listener, send, discover, history, broadcast)
// MUST resolve the relay through this one function. Before this file existed,
// wire-listener-singleton.ts hardcoded ws://127.0.0.1:9741 as its own default
// while entry.ts's presence poller read a DIFFERENT, unprefixed env var
// (`WIRE_RELAY`, defaulting to the wrong http:// scheme) that never reached
// the listener at all (startWireListener() was called with zero arguments).
// That split meant presence and the listener could silently point at two
// different relays with no error. This function eliminates the split: it is
// the only place a relay URL is chosen from environment/defaults.
//
// Precedence: SVELKA_WIRE_RELAY (canonical) > legacy WIRE_RELAY (still
// honoured so existing shell setups keep working) > loopback default.
export const CANONICAL_DEFAULT_WIRE_RELAY = "ws://127.0.0.1:9741";

function normalizeRelay(relay: string, target: "ws" | "http"): string {
	const value = relay.trim();
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error(`Invalid Wire relay URL: ${value}`);
	}

	const protocol = parsed.protocol.toLowerCase();
	if (protocol !== "ws:" && protocol !== "wss:" && protocol !== "http:" && protocol !== "https:") {
		throw new Error(`Unsupported Wire relay protocol: ${parsed.protocol}`);
	}
	if (!parsed.hostname) throw new Error(`Invalid Wire relay URL: ${value}`);

	if (target === "ws") {
		parsed.protocol = protocol === "https:" || protocol === "wss:" ? "wss:" : "ws:";
	} else {
		parsed.protocol = protocol === "https:" || protocol === "wss:" ? "https:" : "http:";
	}
	return parsed.toString().replace(/\/$/, "");
}

/** Normalize a relay URL to its ws(s):// form (the scheme WireListener/wire
 *  listen expect). Accepts http(s):// input too, since some callers resolve
 *  the relay as an HTTP base URL. Invalid/unsupported schemes fail closed
 *  rather than being partially rewritten into a different URL. */
export function toWsRelay(relay: string): string {
	return normalizeRelay(relay, "ws");
}

/** Normalize a relay URL to its http(s):// form (the scheme the HTTP API,
 *  discover/register/history/broadcast, expect). */
export function toHttpRelay(relay: string): string {
	return normalizeRelay(relay, "http");
}

/**
 * Resolve the one relay URL every Wire operation in this process should use.
 * Returns the ws(s):// form; callers needing http(s):// should pass the
 * result through toHttpRelay(). Pass an explicit override (e.g. a value
 * threaded from an active Wire session) to take precedence over env/default.
 */
export function resolveWireRelay(explicit?: string): string {
	const value =
		explicit?.trim() ||
		process.env.SVELKA_WIRE_RELAY?.trim() ||
		process.env.WIRE_RELAY?.trim() ||
		CANONICAL_DEFAULT_WIRE_RELAY;
	return toWsRelay(value);
}
