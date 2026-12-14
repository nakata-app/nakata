#!/usr/bin/env bun

// Smoke test: internal URI schemes for the Read tool (src/tools/uri-resolvers.ts).
// resolveUri() is registry-gated: only a KNOWN scheme is treated as a URI; a bare
// path or an unregistered scheme returns null so Read falls through to the
// filesystem. Deterministic: readAgentOutput/readMcpResource are local mocks.

import type { ToolContext, ToolResultData } from "../src/tools/types.ts";
import { resolveUri, URI_SCHEMES } from "../src/tools/uri-resolvers.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function baseCtx(over: Partial<ToolContext> = {}): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map(), ...over };
}

async function main(): Promise<void> {
	// ── registry-gated detection: non-URIs fall through (null) ────────────────
	check("bare path is not a URI", (await resolveUri("src/tools/read.ts", baseCtx())) === null);
	check("relative dotted path is not a URI", (await resolveUri("./a/b.json", baseCtx())) === null);
	check("windows path is not a URI", (await resolveUri("C:\\Users\\x", baseCtx())) === null);
	check("unknown scheme http:// falls through", (await resolveUri("http://example.com", baseCtx())) === null);
	check("unknown scheme file:// falls through", (await resolveUri("file:///etc/hosts", baseCtx())) === null);

	// URI_SCHEMES advertises both registered schemes for the tool description.
	check("URI_SCHEMES lists agent://", URI_SCHEMES.includes("agent://"));
	check("URI_SCHEMES lists mcp://", URI_SCHEMES.includes("mcp://"));

	// ── agent:// ──────────────────────────────────────────────────────────────
	{
		// no runner wired (headless / inside a sub-agent) → clear unavailability
		const r = (await resolveUri("agent://abc", baseCtx()))!;
		check("agent:// without runner is an error", Boolean(r.isError) && r.content.includes("unavailable"));
	}
	{
		let askedId: string | undefined;
		const ctx = baseCtx({
			readAgentOutput: (id: string): ToolResultData => {
				askedId = id;
				return { content: "plain sub-agent text" };
			},
		});
		const r = (await resolveUri("agent://sub-1", ctx))!;
		check("agent://<id> returns the sub-agent output", !r.isError && r.content === "plain sub-agent text");
		check("agent://<id> forwards the trimmed id", askedId === "sub-1");
	}
	{
		const ctx = baseCtx({ readAgentOutput: () => ({ content: "x" }) });
		const r = (await resolveUri("agent://", ctx))!;
		check("agent:// with empty id is an error", Boolean(r.isError) && r.content.includes("missing agent id"));
	}
	{
		// unknown id: the mock mimics the real reader's error shape
		const ctx = baseCtx({ readAgentOutput: (id) => ({ content: `no sub-agent with id "${id}"`, isError: true }) });
		const r = (await resolveUri("agent://ghost", ctx))!;
		check("agent://<unknown> propagates the reader error", Boolean(r.isError));
	}
	{
		// JSON field extraction: dotted path, object + array indexing
		const json = JSON.stringify({ findings: [{ title: "heap overflow" }], count: 1 });
		const ctx = baseCtx({ readAgentOutput: () => ({ content: json }) });
		check(
			"agent://<id>/findings.0.title extracts a nested field",
			(await resolveUri("agent://a/findings.0.title", ctx))!.content === "heap overflow",
		);
		check(
			"agent://<id>/count extracts a scalar as string",
			(await resolveUri("agent://a/count", ctx))!.content === "1",
		);
		const oob = (await resolveUri("agent://a/findings.5.title", ctx))!;
		check("agent://<id> array index out of range errors", Boolean(oob.isError) && oob.content.includes("out of range"));
		const nofield = (await resolveUri("agent://a/missing", ctx))!;
		check("agent://<id> unknown field errors", Boolean(nofield.isError) && nofield.content.includes('no field "missing"'));
	}
	{
		// fenced JSON output still parses for field extraction
		const fenced = "```json\n{\"ok\": true}\n```";
		const ctx = baseCtx({ readAgentOutput: () => ({ content: fenced }) });
		check("agent://<id> parses ```json-fenced output", (await resolveUri("agent://a/ok", ctx))!.content === "true");
	}
	{
		// path requested but output is not JSON → explicit, actionable error
		const ctx = baseCtx({ readAgentOutput: () => ({ content: "just prose, no json" }) });
		const r = (await resolveUri("agent://a/foo.bar", ctx))!;
		check("agent://<id>/<path> on non-JSON output errors", Boolean(r.isError) && r.content.includes("not JSON"));
	}

	// ── mcp:// ────────────────────────────────────────────────────────────────
	{
		const r = (await resolveUri("mcp://server/res", baseCtx()))!;
		check("mcp:// without MCP wired is an error", Boolean(r.isError) && r.content.includes("unavailable"));
	}
	{
		let gotServer: string | undefined;
		let gotUri: string | undefined;
		const ctx = baseCtx({
			readMcpResource: async (server: string, uri: string): Promise<ToolResultData> => {
				gotServer = server;
				gotUri = uri;
				return { content: "resource body" };
			},
		});
		const r = (await resolveUri("mcp://files/file:///a/b.txt", ctx))!;
		check("mcp://<server>/<uri> returns the resource", !r.isError && r.content === "resource body");
		check("mcp:// splits off the server name", gotServer === "files");
		// only the FIRST slash splits server from uri; the resource's own :// survives
		check("mcp:// preserves a resource uri containing ://", gotUri === "file:///a/b.txt");
	}
	{
		const ctx = baseCtx({ readMcpResource: async () => ({ content: "x" }) });
		const noSlash = (await resolveUri("mcp://serveronly", ctx))!;
		check("mcp:// without a slash is an error", Boolean(noSlash.isError) && noSlash.content.includes("expected"));
		const noUri = (await resolveUri("mcp://server/", ctx))!;
		check("mcp:// with empty resource uri is an error", Boolean(noUri.isError) && noUri.content.includes("required"));
	}

	console.error(`\nsmoke-uri-resolvers: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
