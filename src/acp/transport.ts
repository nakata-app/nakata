// Svelka ACP (Agent Client Protocol) transport over stdio.
//
// Wire format: newline-delimited JSON. One complete JSON-RPC message per line.
// CRITICAL: stdout carries ONLY JSON-RPC lines. Every log/diagnostic MUST go to
// stderr, a single stray byte on stdout corrupts the protocol for the client.
//
// The transport is bidirectional: the client sends requests/notifications to us,
// and we can send outbound requests to the client (e.g. session/request_permission)
// and await their responses. `readMessages()` yields every inbound frame; the
// server routes responses back here via `resolveResponse()`.

import type { Readable, Writable } from "node:stream";
import { enqueueLine } from "../mcp/stdio-write.ts";

export const MAX_ACP_JSON_RPC_LINE_CHARS = 4 * 1024 * 1024;

export interface JsonRpcMessage {
	jsonrpc: "2.0";
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

type Pending = {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
	cleanup?: () => void;
};

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("ACP request aborted");
}

export class Transport {
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();

	constructor(
		private readonly input: Readable = process.stdin,
		private readonly output: Writable = process.stdout,
		private readonly diagnostic: (message: string) => void = (message) => { process.stderr.write(message); },
	) {}

	/** Line-buffered reader. Yields one parsed JSON-RPC message per newline. */
	async *readMessages(): AsyncGenerator<JsonRpcMessage> {
		let buf = "";
		let discardingOversizedLine = false;
		this.input.setEncoding("utf8");
		for await (const chunk of this.input as AsyncIterable<string>) {
			let start = 0;
			while (start <= chunk.length) {
				const newline = chunk.indexOf("\n", start);
				const end = newline === -1 ? chunk.length : newline;
				const segment = chunk.slice(start, end);

				if (!discardingOversizedLine) {
					if (buf.length + segment.length > MAX_ACP_JSON_RPC_LINE_CHARS) {
						buf = "";
						discardingOversizedLine = true;
						this.diagnostic("[acp] dropped oversized JSON-RPC line\n");
					} else {
						buf += segment;
					}
				}

				if (newline === -1) break;
				if (discardingOversizedLine) {
					discardingOversizedLine = false;
					buf = "";
				} else {
					const line = buf.trim();
					buf = "";
					if (line) {
						const msg = this.parse(line);
						if (msg) yield msg;
					}
				}
				start = newline + 1;
			}
		}
		if (!discardingOversizedLine) {
			const tail = buf.trim();
			if (tail) {
				const msg = this.parse(tail);
				if (msg) yield msg;
			}
		}
	}

	private parse(line: string): JsonRpcMessage | null {
		try {
			return JSON.parse(line) as JsonRpcMessage;
		} catch {
			// Never echo malformed inbound content to diagnostics: ACP prompts can
			// contain credentials/private text and parse failure is not consent to log it.
			this.diagnostic(`[acp] dropped unparseable JSON-RPC line (${line.length} chars)\n`);
			return null;
		}
	}

	private write(msg: JsonRpcMessage): void {
		enqueueLine(this.output, `${JSON.stringify(msg)}\n`);
	}

	/** Reply to an inbound request with a result. */
	send(id: number | string, result: unknown): void {
		this.write({ jsonrpc: "2.0", id, result });
	}

	/** Reply to an inbound request with an error. */
	error(id: number | string, code: number, message: string, data?: unknown): void {
		this.write({ jsonrpc: "2.0", id, error: { code, message, data } });
	}

	/** Fire-and-forget notification (no id, no response expected). */
	notify(method: string, params: unknown): void {
		this.write({ jsonrpc: "2.0", method, params });
	}

	/** Outbound request to the client; resolves when its response arrives. */
	request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
		const id = this.nextId++;
		if (signal?.aborted) return Promise.reject(abortReason(signal));
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				const current = this.pending.get(id);
				if (!current) return;
				this.pending.delete(id);
				current.cleanup?.();
				reject(abortReason(signal!));
			};
			const cleanup = signal ? () => signal.removeEventListener("abort", onAbort) : undefined;
			this.pending.set(id, { resolve, reject, ...(cleanup ? { cleanup } : {}) });
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				this.write({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				this.pending.delete(id);
				cleanup?.();
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/**
	 * Route a response frame (has `id`, no `method`) to its pending outbound
	 * request. Returns true if it was a response we were awaiting, so the server
	 * loop knows not to treat it as an inbound request.
	 */
	resolveResponse(msg: JsonRpcMessage): boolean {
		if (msg.method !== undefined || msg.id === undefined) return false;
		const id = msg.id as number;
		const p = this.pending.get(id);
		if (!p) return false;
		this.pending.delete(id);
		p.cleanup?.();
		if (msg.error) p.reject(new Error(msg.error.message));
		else p.resolve(msg.result);
		return true;
	}
}
