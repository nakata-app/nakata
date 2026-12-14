#!/usr/bin/env bun
// Minimal stdio LANGUAGE server for tests. Speaks LSP's Content-Length-framed
// JSON-RPC 2.0 (via the real LspTransport, so the framing is exercised too):
// initialize, initialized, textDocument/{didOpen,didChange,didClose}, shutdown,
// exit. On open/change it publishes diagnostics: any line containing the marker
// "LSP_ERR" becomes an Error diagnostic. To exercise the manager's settle window
// it publishes an empty set first, then the real set a tick later.

import { LspTransport } from "../src/lsp/transport.ts";

const transport = new LspTransport();

function send(obj: unknown): void {
	process.stdout.write(transport.encode(obj));
}

interface Msg {
	id?: number;
	method?: string;
	params?: {
		textDocument?: { uri?: string; text?: string };
		contentChanges?: { text?: string }[];
		position?: { line?: number; character?: number };
	};
}

/** Last document the client opened/changed, echoed back in navigation answers. */
let lastUri = "file:///mock.ts";

/** Build diagnostics for `text`: one Error per line containing "LSP_ERR". */
function diagnose(text: string): unknown[] {
	const diags: unknown[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const col = lines[i].indexOf("LSP_ERR");
		if (col < 0) continue;
		diags.push({
			range: {
				start: { line: i, character: col },
				end: { line: i, character: col + 7 },
			},
			severity: 1,
			source: "mock-lsp",
			code: "MOCK001",
			message: "mock error marker found",
		});
	}
	return diags;
}

function handle(msg: Msg): void {
	switch (msg.method) {
		case "initialize":
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					capabilities: { textDocumentSync: 1, workspaceSymbolProvider: true },
					serverInfo: { name: "mock-lsp", version: "0.0.1" },
				},
			});
			return;
		case "initialized":
			return;
		case "textDocument/didOpen":
		case "textDocument/didChange": {
			const uri = msg.params?.textDocument?.uri;
			if (typeof uri === "string") lastUri = uri;
			const text =
				msg.method === "textDocument/didOpen"
					? (msg.params?.textDocument?.text ?? "")
					: (msg.params?.contentChanges?.[0]?.text ?? "");
			// Settle test: empty first, then the real diagnostics after a tick.
			send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } });
			const diagnostics = diagnose(text);
			setTimeout(() => {
				send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
			}, 30);
			return;
		}
		case "textDocument/didClose":
			return;
		// ── navigation: canned but well-formed answers, echoing the open uri ──────
		case "textDocument/definition":
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { uri: lastUri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } } },
			});
			return;
		case "textDocument/references":
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: [
					{ uri: lastUri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } } },
					{ uri: lastUri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 3 } } },
				],
			});
			return;
		case "textDocument/hover":
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { contents: { kind: "markdown", value: "```ts\nconst foo: number\n```" } },
			});
			return;
		case "textDocument/documentSymbol":
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: [
					{
						name: "foo",
						kind: 12, // Function
						range: { start: { line: 0, character: 0 }, end: { line: 4, character: 1 } },
						selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } },
						children: [
							{
								name: "inner",
								kind: 13, // Variable
								range: { start: { line: 1, character: 1 }, end: { line: 1, character: 10 } },
								selectionRange: { start: { line: 1, character: 1 }, end: { line: 1, character: 6 } },
							},
						],
					},
				],
			});
			return;
		// workspace/symbol: flat SymbolInformation[] with a location (project-wide).
		case "workspace/symbol":
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: [
					{
						name: "foo",
						kind: 12, // Function
						location: {
							uri: lastUri,
							range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
						},
					},
				],
			});
			return;
		case "shutdown":
			send({ jsonrpc: "2.0", id: msg.id, result: null });
			return;
		case "exit":
			process.exit(0);
	}
}

process.stdin.on("data", (chunk: Buffer) => {
	let messages: object[];
	try {
		messages = transport.onData(chunk);
	} catch (err) {
		process.stderr.write(`mock-lsp: parse error: ${String(err)}\n`);
		return;
	}
	for (const m of messages) handle(m as Msg);
});
process.stderr.write("mock-lsp: ready\n");
