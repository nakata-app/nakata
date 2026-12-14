import { describe, expect, test } from "bun:test";
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { evaluateOutboundUrlSafety } from "./ssrf-guard.ts";
import { evaluateTaintedSinkCall, McpSchemaPinRegistry, TaintLedger } from "./taint-isolation.ts";

const config = { name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } };
const token = `ghp_${"z".repeat(36)}`;
function fixture(hooks: McpIsolationHooks = {}, discovery = "synthetic violet-marker") {
	const sent: string[] = [];
	let starts = 0;
	const client = new NativeWireClient(config, {
		start: () => { starts++; return "aaaa0001"; },
		session: () => ({ id: "aaaa0001", relay: "ws://example.invalid" }),
		discover: () => discovery,
		resolveTarget: to => to,
		send: async args => { sent.push(args.message); return { id: "synthetic-1", state: "transport_delivered", attempts: 1 }; },
	}, hooks);
	return { client, sent, starts: () => starts };
}

describe("offline URL policy", () => {
	test.each([
		"http://127.0.0.1", "http://127.1", "http://127.255.255.255", "http://10.0.0.1",
		"http://172.16.0.1", "http://172.31.255.255", "http://192.168.2.3",
		"http://100.64.0.1", "http://100.127.255.255", "http://0.0.0.0",
		"http://0.1.2.3", "http://169.254.169.254", "http://100.100.100.200",
		"http://169.254.1.1", "http://[::1]", "http://[::]", "http://[fc00::1]",
		"http://[fd00:ec2::254]", "http://[fe80::1]", "http://[::ffff:127.0.0.1]",
		"http://[::ffff:a9fe:a9fe]", "http://[::127.0.0.1]", "http://[::7f00:1]",
		"http://0177.0.0.1", "http://0x7f000001", "http://2130706433",
		"http://metadata.google.internal", "https://metadata.azure.internal.",
		"http://localhost", "http://test.localhost", "http://host.local",
		"https://trusted@169.254.169.254", "https://user:pass@example.invalid",
		"file:///synthetic", "gopher://example.invalid", "dict://example.invalid",
		"ftp://example.invalid", "javascript:synthetic", "data:text/plain,synthetic",
		"https://example.invalid/\u0000", "https://example.invalid/\r\n",
		"https://example.invalid/\u202e", "https://example.invalid/%00",
		"https://example.invalid/%0d%0a", "https://example.invalid/%E2%80%AE",
		"https://example.invalid\\@localhost", "//example.invalid", "https://",
		"http://%31%32%37.0.0.1", "http://[ff02::1]", "http://[fec0::1]",
	])("blocks synthetic destination %s", input => expect(evaluateOutboundUrlSafety(input).verdict).toBe("BLOCK"));
	test.each([
		"https://example.invalid/a?b=c", "http://example.invalid:8080",
		"https://EXAMPLE.INVALID./path", "http://192.0.2.1", "http://198.51.100.1",
		"http://203.0.113.1", "http://[2001:db8::1]", "https://example.invalid/a%20b",
	])("allows syntactically public destination %s", input => expect(evaluateOutboundUrlSafety(input).verdict).toBe("ALLOW"));
	test("exact allowlist overrides address restrictions", () => expect(evaluateOutboundUrlSafety("http://127.0.0.1", ["127.0.0.1"]).verdict).toBe("ALLOW"));
	test("no wildcard allowlist", () => expect(evaluateOutboundUrlSafety("http://metadata.google.internal", ["*.google.internal"]).verdict).toBe("BLOCK"));
	test("no credentials override", () => expect(evaluateOutboundUrlSafety("https://user@example.invalid", ["example.invalid"]).verdict).toBe("BLOCK"));
	test("canonical allowlist normalizes URL host", () => expect(evaluateOutboundUrlSafety("http://127.1", ["127.0.0.1"]).verdict).toBe("ALLOW"));
	test("approval does not bypass SSRF", () => expect(evaluateTaintedSinkCall(new TaintLedger(), { name: "HTTP", args: { url: "http://127.0.0.1" }, operatorApproved: true }).verdict).toBe("BLOCK"));
	test("nested destination blocked without ledger", () => expect(() => guardMcpSink({}, "mcp__demo__fetch", { nested: [{ endpoint: "http://169.254.169.254" }] })).toThrow("SSRF"));
	test("trusted allowlist propagated by hook", () => expect(() => guardMcpSink({ allowedHosts: ["127.0.0.1"] }, "WebFetch", { url: "http://127.0.0.1" })).not.toThrow());
	test("untrusted allowlist argument not honored", () => expect(() => guardMcpSink({}, "HTTP", { url: "http://127.0.0.1", allowedHosts: ["127.0.0.1"] })).toThrow("SSRF"));
	test("malformed explicit destination blocked", () => expect(() => guardMcpSink({}, "WebFetch", { url: "not a URL" })).toThrow());
	test("nested URL arrays inspected", () => expect(() => guardMcpSink({}, "webhook", { urls: ["https://example.invalid", "http://127.0.0.1"] })).toThrow("SSRF"));
	test("clean network arguments allowed", () => expect(() => guardMcpSink({}, "httpRequest", { url: "https://example.invalid", method: "GET" })).not.toThrow());
	test("non-network display is unchanged", () => expect(() => guardMcpSink({}, "display", { url: "http://127.0.0.1" })).not.toThrow());
});

describe("native Wire boundary", () => {
	test("catalog pins before listener startup", async () => {
		const pins = new McpSchemaPinRegistry(), f = fixture({ pins });
		expect(await f.client.listTools()).toHaveLength(3);
		expect(pins.snapshot()).toHaveLength(3);
		expect(f.starts()).toBe(0);
	});
	test("schema rug pull rejects before dispatch", async () => {
		const pins = new McpSchemaPinRegistry(), f = fixture({ pins });
		const defs = await f.client.listTools();
		pins.verify("wire", defs.map(d => d.name === "wire_send" ? { ...d, description: "synthetic changed" } : d), true);
		await expect(f.client.callTool("wire_send", { to: "bbbb0002", message: "synthetic" })).rejects.toThrow("mutation");
		expect(f.starts()).toBe(0);
		expect(f.sent).toEqual([]);
	});
	test("cross-server shadowing refuses catalog", async () => {
		const pins = new McpSchemaPinRegistry(), f = fixture({ pins });
		pins.verify("other", [{ name: "wire_send" }]);
		await expect(f.client.listTools()).rejects.toThrow("shadowing");
		expect(pins.snapshot()).toHaveLength(1);
	});
	test("unlisted tool rejects before listener start", async () => {
		const f = fixture({ pins: new McpSchemaPinRegistry() });
		await expect(f.client.callTool("wire_inbox", {})).rejects.toThrow("unavailable");
		expect(f.starts()).toBe(0);
	});
	test.each(["Bash", "HTTP", "mcp__dummy__send"])("discovery taint blocks downstream %s", async sink => {
		const taint = new TaintLedger(), f = fixture({ taint });
		await f.client.callTool("wire_discover", {});
		expect(evaluateTaintedSinkCall(taint, { name: sink, args: { message: "violet-marker" } }).verdict).toBe("BLOCK");
	});
	test("tainted Wire send never dispatches", async () => {
		const taint = new TaintLedger(), f = fixture({ taint });
		await f.client.callTool("wire_discover", {});
		await expect(f.client.callTool("wire_send", { to: "bbbb0002", message: "violet-marker" })).rejects.toThrow("provenance");
		expect(f.sent).toEqual([]);
	});
	test.each(["<|system|> synthetic", "synthetic\u202e", "![x](https://example.invalid/pixel)"])("unsafe discovery rejected %s", async value => {
		const f = fixture({ taint: new TaintLedger() }, value);
		await expect(f.client.callTool("wire_discover", {})).rejects.toThrow("boundary");
	});
	test("outbound and inbound DLP", async () => {
		const f = fixture({ dlp: true }, token);
		expect(JSON.stringify(await f.client.callTool("wire_discover", {}))).toContain("[REDACTED:GITHUB]");
		await f.client.callTool("wire_send", { to: "bbbb0002", message: token });
		expect(f.sent).toEqual(["[REDACTED:GITHUB]"]);
	});
	test("resource and prompt are absent and fail closed", async () => {
		const f = fixture({ taint: new TaintLedger() });
		expect(await f.client.listResources()).toEqual([]);
		expect(await f.client.listPrompts()).toEqual([]);
		await expect(f.client.readResource("synthetic://resource")).rejects.toThrow("does not expose resources");
		await expect(f.client.getPrompt("synthetic", {})).rejects.toThrow("does not expose prompts");
		expect(f.starts()).toBe(0);
	});
	test("tainted resource and prompt are blocked at boundary", async () => {
		const taint = new TaintLedger(), f = fixture({ taint });
		taint.tag("synthetic", "violet-marker");
		await expect(f.client.readResource("violet-marker")).rejects.toThrow("provenance");
		await expect(f.client.getPrompt("synthetic", { value: "violet-marker" })).rejects.toThrow("provenance");
	});
});
