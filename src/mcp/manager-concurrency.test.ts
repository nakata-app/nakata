import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "./manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("McpManager bounded concurrency", () => {
	test("enableAllDeferred and listResources run concurrently and isolate per-server errors", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mcp-mgr-conc-"));
		const fakeHome = join(dir, "home");
		tempDirs.push(dir);
		const slowOk = join(dir, "slow-ok.ts");
		const slowFail = join(dir, "slow-fail.ts");
		writeFileSync(
			slowOk,
			`
			for await (const line of console) {
				const m = JSON.parse(line);
				if (m.id === undefined) continue;
				if (m.method === "initialize") {
					await Bun.sleep(60);
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18" } }));
				} else if (m.method === "tools/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } }));
				} else if (m.method === "prompts/list") {
					console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { prompts: [] } }));
				} else if (m.method === "resources/list") {
					await Bun.sleep(60);
					if (process.env.FAIL_RESOURCES === "1") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "boom" } }));
					} else {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { resources: [{ uri: "res://item", name: "item" }] } }));
					}
				}
			}
			`,
		);
		writeFileSync(slowFail, `await Bun.sleep(60); process.exit(1);`);

		const mcpServers: Record<string, { command: string; args: string[]; lazy: boolean; env?: Record<string, string> }> = {};
		for (let i = 0; i < 6; i++) {
			mcpServers[`ok${i}`] = {
				command: process.execPath,
				args: [slowOk],
				lazy: true,
				env: i === 2 ? { FAIL_RESOURCES: "1" } : undefined,
			};
		}
		mcpServers["broken"] = { command: process.execPath, args: [slowFail], lazy: true };
		writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers }));

		const prevHome = process.env.SVELKA_MCP_HOME;
		const prevLazy = process.env.SVELKA_MCP_LAZY;
		process.env.SVELKA_MCP_HOME = fakeHome;
		delete process.env.SVELKA_MCP_LAZY;

		const mgr = new McpManager(dir, { securityMode: "off" });
		try {
			await mgr.start(() => {});
			const t0 = performance.now();
			await mgr.enableAllDeferred();
			const enableMs = performance.now() - t0;

			// 6 healthy + 1 broken server connected concurrently (7 * 60ms = 420ms sequential)
			expect(enableMs).toBeLessThan(350);
			expect(mgr.serverNames()).toHaveLength(6);
			expect(mgr.deferredServerNames()).toEqual(["broken"]);

			const t1 = performance.now();
			const resources = await mgr.listResources();
			const resMs = performance.now() - t1;
			expect(resMs).toBeLessThan(280);
			expect(resources).toHaveLength(6);
			expect(resources.find((r) => r.server === "ok2")?.resources).toEqual([]);
			expect(resources.find((r) => r.server === "ok0")?.resources).toEqual([{ uri: "res://item", name: "item" }]);
		} finally {
			mgr.shutdown();
			if (prevHome !== undefined) process.env.SVELKA_MCP_HOME = prevHome;
			else delete process.env.SVELKA_MCP_HOME;
			if (prevLazy !== undefined) process.env.SVELKA_MCP_LAZY = prevLazy;
		}
	});
});
