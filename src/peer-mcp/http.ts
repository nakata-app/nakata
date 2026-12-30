import { createHash, timingSafeEqual } from "node:crypto";
import { objectValue, safeText, validPayload } from "./bridge-validation.ts";
import type {
	JsonRpcRequest,
	JsonRpcResponse,
	PeerMcpServer,
} from "./server.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface PeerMcpHttpOptions {
	path?: string;
	bearerToken?: string;
}

interface JsonRpcHandler {
	handle(request: JsonRpcRequest): Promise<JsonRpcResponse | null>;
}

function unauthorized(): Response {
	return new Response("Unauthorized", {
		status: 401,
		headers: {
			"WWW-Authenticate": 'Bearer realm="svelka-peer-mcp"',
			"Cache-Control": "no-store",
		},
	});
}

function tokenMatches(header: string | null, expected?: string): boolean {
	if (!expected) return true;
	const prefix = "Bearer ";
	if (!header?.startsWith(prefix)) return false;
	const actual = createHash("sha256").update(header.slice(prefix.length)).digest();
	const wanted = createHash("sha256").update(expected).digest();
	return timingSafeEqual(actual, wanted);
}

function browserOriginAllowed(origin: string | null): boolean {
	if (!origin) return true;
	try {
		const url = new URL(origin);
		return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
	} catch {
		return false;
	}
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

/**
 * Stateless Streamable-HTTP-compatible MCP request surface.
 *
 * The trusted PeerMcpServer and its PeerRuntime stay in-process. This adapter
 * only changes transport: every JSON-RPC request is still handled by the same
 * Svelka permission, audit, sandbox and tool-registry boundary as stdio.
 *
 * Bind this handler to loopback by default. If it must leave the host, use a
 * trusted MCP tunnel/reverse proxy and authentication; never expose it as an
 * unauthenticated public shell endpoint.
 */
export function createPeerMcpHttpHandler(
	server: JsonRpcHandler | Pick<PeerMcpServer, "handle">,
	options: PeerMcpHttpOptions = {},
): (request: Request) => Promise<Response> {
	const path = options.path ?? "/mcp";
	if (!path.startsWith("/") || path.includes("?") || path.includes("#") || !safeText(path)) {
		throw new Error("invalid MCP HTTP path");
	}
	if (
		options.bearerToken !== undefined &&
		(Buffer.byteLength(options.bearerToken) < 32 || Buffer.byteLength(options.bearerToken) > 4096 || !safeText(options.bearerToken))
	) {
		throw new Error("SVELKA_PEER_MCP_TOKEN must be at least 32 bytes");
	}
	const handle = async (request: Request): Promise<Response> => {
		for (const [key, value] of request.headers) if (!safeText(key) || !safeText(value) || value.length > 8192) return new Response("Bad Request", {status:400});
		const url = new URL(request.url);
		if (url.pathname !== path && url.pathname !== "/healthz") {
			return new Response("Not Found", { status: 404 });
		}
		if (!browserOriginAllowed(request.headers.get("origin"))) {
			return new Response("Forbidden", {
				status: 403,
				headers: { "Cache-Control": "no-store" },
			});
		}
		if (!tokenMatches(request.headers.get("authorization"), options.bearerToken)) {
			return unauthorized();
		}
		if (url.pathname === "/healthz") {
			if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
			return json({ ok: true, service: "svelka-peer-mcp" });
		}
		if (request.method !== "POST") {
			return new Response("Method Not Allowed", {
				status: 405,
				headers: { Allow: "POST", "Cache-Control": "no-store" },
			});
		}
		const contentType = request.headers
			.get("content-type")
			?.split(";", 1)[0]
			?.trim()
			.toLowerCase();
		if (contentType !== "application/json") {
			return new Response("Unsupported Media Type", { status: 415 });
		}
		const length = request.headers.get("content-length");
		if (length !== null && !/^\d+$/.test(length)) return new Response("Bad Request", { status: 400 });
		const declared = Number(length);
		if (declared > MAX_BODY_BYTES) {
			return new Response("Payload Too Large", { status: 413 });
		}
		const reader = request.body?.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			while (reader) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value.byteLength === 0) continue;
				size += value.byteLength;
				if (size > MAX_BODY_BYTES) {
					await reader.cancel().catch(() => {});
					return new Response("Payload Too Large", { status: 413 });
				}
				chunks.push(value);
			}
		} catch {
			return new Response("Bad Request", { status: 400 });
		} finally {
			reader?.releaseLock();
		}
		const body =
			chunks.length === 0
				? ""
				: chunks.length === 1
					? Buffer.from(chunks[0]!.buffer, chunks[0]!.byteOffset, chunks[0]!.byteLength).toString("utf8")
					: Buffer.concat(chunks, size).toString("utf8");
		let rpc: JsonRpcRequest;
		try {
			rpc = JSON.parse(body) as JsonRpcRequest;
		} catch {
			return json(
				{
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "parse error" },
				},
				400,
			);
		}
		if (!objectValue(rpc) || !validPayload(rpc)) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400);
		const response = await server.handle(rpc);
		if (response === null) {
			return new Response(null, {
				status: 202,
				headers: { "Cache-Control": "no-store" },
			});
		}
		return json(response);
	};
	let inFlight = 0;
	return async (request) => {
		if (inFlight >= 16) return new Response("Too Many Requests", {status:429});
		inFlight++;
		try { return await handle(request); } finally { inFlight--; }
	};
}
