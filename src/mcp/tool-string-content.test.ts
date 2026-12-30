import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "./manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Regression: MCP spec allows a tool result to carry `content` as a plain
// string. flattenContent used to iterate a string character-by-character and
// silently drop the payload (b.text undefined per char -> empty string).
describe("McpManager string content results", () => {
	test("tools/call returning content as a plain string is not dropped", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mcp-str-content-"));
		tempDirs.push(dir);
		const server = join(dir, "server.ts");
		writeFileSync(
			server,
			`
			for await (const line of console) {
				const m = JSON.parse(line);
				if (m.id === undefined) continue;
				if (m.method === "initialize") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18" } }));
				} else if (m.method === "tools/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } }));
				} else if (m.method === "prompts/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { prompts: [] } }));
				} else if (m.method === "resources/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { resources: [] } }));
				} else if (m.method === "tools/call") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: "plain string result" } }));
				}
			}
			`,
		);
		const home = join(dir, "home");
		mkdirSync(home, { recursive: true });
		writeFileSync(
			join(home, ".mcp.json"),
			JSON.stringify({ mcpServers: { strsrv: { command: "bun", args: [server] } } }),
		);
		const prevHome = process.env.SVELKA_MCP_HOME;
		process.env.SVELKA_MCP_HOME = home;
		// Security proxy is orthogonal here and fails closed when Pipelock is not
		// installed (CI runners have no ~/.nakata/security-tools/bin/pipelock).
		const manager = new McpManager(dir, { securityMode: "off" });
		await manager.start(() => {}, { forceLazy: true });
		try {
			const { ok, tools } = await manager.enableServer("strsrv");
			expect(ok).toBe(true);
			const echo = tools.find((t) => t.name === "mcp__strsrv__echo");
			expect(echo).toBeDefined();
			const res = await echo!.execute({}, { onPartial: undefined } as any);
			expect(res.content).toBe("plain string result");
			expect(res.isError ?? false).toBe(false);
		} finally {
			manager.shutdown();
			if (prevHome === undefined) delete process.env.SVELKA_MCP_HOME;
			else process.env.SVELKA_MCP_HOME = prevHome;
		}
	});
});

describe("McpClient list methods reject non-array garbage", () => {
	test("tools/resources/prompts returned as non-array values resolve to empty lists", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mcp-garbage-lists-"));
		tempDirs.push(dir);
		const server = join(dir, "server.ts");
		writeFileSync(
			server,
			`
			for await (const line of console) {
				const m = JSON.parse(line);
				if (m.id === undefined) continue;
				if (m.method === "initialize") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18" } }));
				} else if (m.method === "tools/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: "garbage" } }));
				} else if (m.method === "resources/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { resources: 42 } }));
				} else if (m.method === "prompts/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { prompts: { not: "an array" } } }));
				}
			}
			`,
		);
		const home = join(dir, "home");
		mkdirSync(home, { recursive: true });
		writeFileSync(
			join(home, ".mcp.json"),
			JSON.stringify({ mcpServers: { garbage: { command: "bun", args: [server] } } }),
		);
		const prevHome = process.env.SVELKA_MCP_HOME;
		process.env.SVELKA_MCP_HOME = home;
		const manager = new McpManager(dir, { securityMode: "off" });
		await manager.start(() => {}, { forceLazy: true });
		try {
			const { tools } = await manager.enableServer("garbage");
			expect(tools).toEqual([]);
		} finally {
			manager.shutdown();
			if (prevHome === undefined) delete process.env.SVELKA_MCP_HOME;
			else process.env.SVELKA_MCP_HOME = prevHome;
		}
	});
});
