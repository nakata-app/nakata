#!/usr/bin/env bun
// Minimal stdio MCP server for tests. Speaks newline-delimited JSON-RPC 2.0:
// initialize, tools/list, tools/call (echo), resources/list, resources/read.
// Diagnostics go to stderr; protocol messages to stdout (one JSON per line).

function send(obj: unknown): void {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function handle(msg: {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
}): void {
	const { id, method, params } = msg;
	// Notifications (no id) require no response.
	if (typeof id !== "number") return;

	switch (method) {
		case "initialize":
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: "2025-06-18",
					capabilities: { tools: {}, resources: {} },
					serverInfo: { name: "mock-mcp", version: "0.0.1" },
					instructions: "Use the echo tool to repeat text back.",
				},
			});
			return;
		case "tools/list":
			send({
				jsonrpc: "2.0",
				id,
				result: {
					tools: [
						{
							name: "echo",
							description: "Echo back the provided text.",
							inputSchema: {
								type: "object",
								properties: { text: { type: "string" } },
								required: ["text"],
								additionalProperties: false,
							},
						},
					],
				},
			});
			return;
		case "tools/call": {
			const name = params?.name;
			const args = (params?.arguments ?? {}) as { text?: unknown };
			if (name === "noisy") {
				// Emit transport noise on stdout BEFORE the real response to exercise
				// the client's framing robustness. All of these lands on the same
				// ordered stdout stream ahead of the valid reply, so the test is
				// deterministic (no timing race): a malformed JSON line, a server
				// notification (no id), an empty line, a whitespace-only line, and a
				// stray response for an unknown id must all be skipped without wedging
				// the stream or rejecting the pending request.
				process.stdout.write("definitely not json {{{\n");
				send({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "log" } });
				process.stdout.write("\n");
				process.stdout.write("   \n");
				send({ jsonrpc: "2.0", id: 999999, result: { stray: true } });
				send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "survived the noise" }], isError: false } });
				return;
			}
			if (name === "blackhole") {
				// Deliberately send NO response, so the client's request must resolve
				// via its own timeout or via close(), never via a reply.
				return;
			}
			if (name === "flood") {
				// Stream more than the client's MAX_BUFFER_BYTES (16 MiB) with no
				// newline, so its unbounded-buffer guard must trip and drop the
				// connection rather than growing the buffer until the host OOMs.
				process.stdout.write("x".repeat(17 * 1024 * 1024));
				return;
			}
			if (name !== "echo") {
				send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown tool ${String(name)}` } });
				return;
			}
			// Sentinel args drive the manager's bridge() result-handling branches.
			// Normal echo calls (any non-sentinel text) are unaffected.
			if (args.text === "__RPCFAIL__") {
				// A JSON-RPC error reply: the client rejects, so the bridge's catch
				// turns it into an isError result prefixed "MCP tool error:".
				send({ jsonrpc: "2.0", id, error: { code: -32000, message: "tool blew up" } });
				return;
			}
			if (args.text === "__ISERR__") {
				// A successful reply whose RESULT is flagged isError: the bridge must
				// carry that flag through (res.isError === true), not the catch path.
				send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "permission denied" }], isError: true } });
				return;
			}
			if (args.text === "__EMPTY__") {
				// A reply with no content blocks: flattenContent yields "" and the
				// bridge substitutes the "(no content)" placeholder.
				send({ jsonrpc: "2.0", id, result: { content: [], isError: false } });
				return;
			}
			if (args.text === "__MIXED__") {
				// Mixed content blocks exercise flattenContent's non-text branches:
				// a resource block renders as "[resource <uri>]", a typed block with
				// no text or uri renders as "[<type> content]", and the parts join
				// with a newline.
				send({
					jsonrpc: "2.0",
					id,
					result: {
						content: [
							{ type: "text", text: "hello" },
							{ type: "resource", uri: "mock://doc" },
							{ type: "image" },
						],
						isError: false,
					},
				});
				return;
			}
			send({
				jsonrpc: "2.0",
				id,
				result: {
					content: [{ type: "text", text: `echo: ${String(args.text ?? "")}` }],
					isError: false,
				},
			});
			return;
		}
		case "resources/list":
			send({
				jsonrpc: "2.0",
				id,
				result: {
					resources: [
						{ uri: "mock://greeting", name: "Greeting", mimeType: "text/plain" },
					],
				},
			});
			return;
		case "resources/read": {
			const uri = params?.uri;
			if (uri !== "mock://greeting") {
				send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown uri ${String(uri)}` } });
				return;
			}
			send({
				jsonrpc: "2.0",
				id,
				result: {
					contents: [
						{ uri: "mock://greeting", mimeType: "text/plain", text: "hello from mock resource" },
					],
				},
			});
			return;
		}
		case "prompts/list":
			send({
				jsonrpc: "2.0",
				id,
				result: {
					prompts: [
						{
							name: "greet",
							description: "Greet a person by name.",
							arguments: [{ name: "name", description: "who to greet", required: true }],
						},
						// A dotted name is not a typeable slash token, the manager must
						// skip it rather than register a phantom command.
						{ name: "bad.name", description: "un-typeable" },
						// A required + an OPTIONAL arg, rendered from ARRAY-form message
						// content, to drive the manager's optional-arg, array-content,
						// and empty-render branches.
						{
							name: "echo2",
							description: "Echo args back.",
							arguments: [
								{ name: "a", description: "required", required: true },
								{ name: "b", description: "optional", required: false },
							],
						},
					],
				},
			});
			return;
		case "prompts/get": {
			const name = params?.name;
			const args = (params?.arguments ?? {}) as { name?: unknown; a?: unknown; b?: unknown };
			if (name === "echo2") {
				if (args.a === "__EMPTY__") {
					// Renders to no content, so the manager's execute must throw
					// "rendered no content" rather than inject an empty prompt.
					send({ jsonrpc: "2.0", id, result: { description: "empty", messages: [] } });
					return;
				}
				// ARRAY-form message content with two text blocks; the optional arg
				// is omitted when absent (no "B=" line) rather than rendered empty.
				send({
					jsonrpc: "2.0",
					id,
					result: {
						description: "echo2",
						messages: [
							{
								role: "user",
								content: [
									{ type: "text", text: `A=${String(args.a ?? "")}` },
									{ type: "text", text: args.b !== undefined ? `B=${String(args.b)}` : "noB" },
								],
							},
						],
					},
				});
				return;
			}
			if (name !== "greet") {
				send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown prompt ${String(name)}` } });
				return;
			}
			send({
				jsonrpc: "2.0",
				id,
				result: {
					description: "A greeting",
					messages: [
						{
							role: "user",
							content: { type: "text", text: `Please greet ${String(args.name ?? "")} warmly.` },
						},
					],
				},
			});
			return;
		}
		default:
			send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${String(method)}` } });
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	let nl: number;
	while ((nl = buffer.indexOf("\n")) !== -1) {
		const line = buffer.slice(0, nl).trim();
		buffer = buffer.slice(nl + 1);
		if (!line) continue;
		try {
			handle(JSON.parse(line));
		} catch {
			process.stderr.write(`mock-mcp: bad line: ${line}\n`);
		}
	}
});
process.stderr.write("mock-mcp: ready\n");
