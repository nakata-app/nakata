import { describe, expect, test } from "bun:test";
import { NativeWireClient, usesNativeWire } from "./wire-native.ts";
import type { McpServerConfig } from "./types.ts";

const config = { name: "wire", command: "/Users/dev/bin/wire-mcp", args: [], env: {} } as McpServerConfig;

describe("Wire MCP shares the Svelka receive path", () => {
	test("only the local wire-mcp bridge is replaced", () => {
		expect(usesNativeWire(config)).toBe(true);
		expect(usesNativeWire({ ...config, command: "another-server" })).toBe(false);
	});
	test("MCP startup does not start a listener; the first tool call does", async () => {
		let starts = 0;
		const client = new NativeWireClient(config, {
			start: () => { starts++; return "aaaa0001"; },
			session: () => ({ id: "aaaa0001" }),
		});
		await client.start();
		expect(starts).toBe(0);
		await client.callTool("wire_whoami", {});
		expect(starts).toBe(1);
	});
	test("whoami and sends use the listener's identity and relay", async () => {
		const sent: unknown[] = [];
		const client = new NativeWireClient(config, {
			start: () => "aaaa0001",
			session: () => ({ id: "aaaa0001", relay: "ws://127.0.0.1:19847" }),
			resolveTarget: (to) => to,
			send: async (args) => { sent.push(args); return { id: "outer-1", state: "transport_delivered", attempts: 1 }; },
		});
		await client.start();
		expect(JSON.stringify(await client.callTool("wire_whoami", {}))).toContain("aaaa0001");
		await client.callTool("wire_send", { to: "bbbb0002", message: "hello" });
		expect(sent).toEqual([expect.objectContaining({ from: "aaaa0001", to: "bbbb0002", relay: "ws://127.0.0.1:19847" })]);
	});
	test("wire_send to an offline peer is queued, not an error", async () => {
		const sent: unknown[] = [];
		const client = new NativeWireClient(config, {
			start: () => "aaaa0001",
			session: () => ({ id: "aaaa0001", relay: "ws://127.0.0.1:19847" }),
			resolveTarget: (to) => to,
			send: async (args) => { sent.push(args); return { id: "outer-q", state: "queued", attempts: 4, error: "offline" }; },
		});
		await client.start();
		const result = await client.callTool("wire_send", { to: "bbbb0002", message: "offline note" });
		expect(result.isError).toBeFalsy();
		expect(JSON.stringify(result)).toContain("queued for offline peer");
		expect(sent).toHaveLength(1);
	});
	test("only wire_send, wire_discover and wire_whoami exist; nothing waits for an answer", async () => {
		const client = new NativeWireClient(config, {
			start: () => "aaaa0001",
			session: () => ({ id: "aaaa0001" }),
		});
		const tools = (await client.listTools()).map((tool) => tool.name).sort();
		expect(tools).toEqual(["wire_discover", "wire_send", "wire_whoami"]);
		for (const removed of ["wire_ask", "wire_send_active", "wire_status"]) {
			const result = await client.callTool(removed, { to: "bbbb0002", target: "bbbb0002", message: "x", status: "idle" });
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result)).toContain("Unknown Wire tool");
		}
	});
	test("inbox and polling tools are unavailable in direct push mode", async () => {
		const client = new NativeWireClient(config, {
			start: () => "aaaa0001",
			session: () => ({ id: "aaaa0001" }),
			inbox: () => [],
			status: () => ({ on: false, agent: "aaaa0001", status: "stopped", queued: 0, lastError: "unauthorized" }),
		});
		const result = await client.callTool("wire_listen", { timeout: 1 });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).toContain("Inbox polling is removed");
		const tools = await client.listTools();
		expect(tools.some((tool) => tool.name === "wire_inbox" || tool.name === "wire_listen")).toBe(false);
	});
});
