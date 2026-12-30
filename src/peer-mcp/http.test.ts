import { describe, expect, test } from "bun:test";
import { createPeerMcpHttpHandler } from "./http.ts";
import type { JsonRpcRequest, JsonRpcResponse } from "./server.ts";

function request(
	body: string,
	headers: Record<string, string> = {},
	url = "http://127.0.0.1:7331/mcp",
): Request {
	return new Request(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body,
	});
}

function server(
	response: JsonRpcResponse | null = {
		jsonrpc: "2.0",
		id: 1,
		result: { ok: true },
	},
): { calls: JsonRpcRequest[]; handle(req: JsonRpcRequest): Promise<JsonRpcResponse | null> } {
	const calls: JsonRpcRequest[] = [];
	return {
		calls,
		async handle(req) {
			calls.push(req);
			return response;
		},
	};
}

describe("peer MCP HTTP transport", () => {
	test("forwards JSON-RPC requests and returns JSON", async () => {
		const stub = server();
		const handler = createPeerMcpHttpHandler(stub);
		const response = await handler(request(JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
		})));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(await response.json()).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: { ok: true },
		});
		expect(stub.calls).toHaveLength(1);
		expect(stub.calls[0]!.method).toBe("initialize");
	});

	test("notification responses are accepted with 202 and no body", async () => {
		const handler = createPeerMcpHttpHandler(server(null));
		const response = await handler(request(JSON.stringify({
			jsonrpc: "2.0",
			method: "notifications/initialized",
		})));
		expect(response.status).toBe(202);
		expect(await response.text()).toBe("");
	});

	test("bearer authentication is constant-time checked and also protects health", async () => {
		const token = "x".repeat(32);
		const handler = createPeerMcpHttpHandler(server(), { bearerToken: token });
		const denied = await handler(request("{}", {}));
		expect(denied.status).toBe(401);
		const healthDenied = await handler(new Request("http://127.0.0.1:7331/healthz"));
		expect(healthDenied.status).toBe(401);
		const allowed = await handler(request("{}", {
			authorization: `Bearer ${token}`,
		}));
		expect(allowed.status).toBe(200);
		const healthAllowed = await handler(new Request("http://127.0.0.1:7331/healthz", {
			headers: { authorization: `Bearer ${token}` },
		}));
		expect(healthAllowed.status).toBe(200);
	});

	test("rejects browser origins outside loopback", async () => {
		const handler = createPeerMcpHttpHandler(server());
		const response = await handler(request("{}", {
			origin: "https://evil.example",
		}));
		expect(response.status).toBe(403);
		const local = await handler(request("{}", {
			origin: "http://localhost:3000",
		}));
		expect(local.status).toBe(200);
	});

	test("rejects malformed, wrong-media-type, wrong-method and oversized requests", async () => {
		const handler = createPeerMcpHttpHandler(server());
		const malformed = await handler(request("{"));
		expect(malformed.status).toBe(400);

		const wrongType = await handler(new Request("http://127.0.0.1:7331/mcp", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "{}",
		}));
		expect(wrongType.status).toBe(415);

		const wrongMethod = await handler(new Request("http://127.0.0.1:7331/mcp"));
		expect(wrongMethod.status).toBe(405);

		const oversized = await handler(new Request("http://127.0.0.1:7331/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(2 * 1024 * 1024 + 1),
			},
			body: "{}",
		}));
		expect(oversized.status).toBe(413);

		// Streamed chunked body >2 MiB without Content-Length is rejected with 413
		const hugeStream = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new Uint8Array(1024 * 1024 + 10));
				c.enqueue(new Uint8Array(1024 * 1024 + 10));
				c.close();
			},
		});
		const streamOversized = await handler(new Request("http://127.0.0.1:7331/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: hugeStream,
		}));
		expect(streamOversized.status).toBe(413);

		// Mid-frame socket error returns 400
		const brokenStream = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(Buffer.from('{"jsonrpc":"2.0"'));
				c.error(new Error("socket reset"));
			},
		});
		const brokenRes = await handler(new Request("http://127.0.0.1:7331/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: brokenStream,
		}));
		expect(brokenRes.status).toBe(400);

		// Multi-chunk UTF-8 multibyte body decodes cleanly
		const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping", params: { text: "ğüşıöç🚀" } }), "utf8");
		const splitStream = new ReadableStream<Uint8Array>({
			start(c) {
				const mid = payload.length - 10;
				c.enqueue(payload.subarray(0, mid));
				c.enqueue(payload.subarray(mid));
				c.close();
			},
		});
		const multiChunk = await handler(new Request("http://127.0.0.1:7331/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: splitStream,
		}));
		expect(multiChunk.status).toBe(200);
	});

	test("refuses short bearer tokens and invalid MCP paths", () => {
		expect(() => createPeerMcpHttpHandler(server(), {
			bearerToken: "short",
		})).toThrow("SVELKA_PEER_MCP_TOKEN");
		expect(() => createPeerMcpHttpHandler(server(), {
			path: "mcp",
		})).toThrow("invalid MCP HTTP path");
	});
});
