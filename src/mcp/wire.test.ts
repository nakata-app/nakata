import { describe, expect, test } from "bun:test";
import { ToolRegistry } from "../tools/registry.ts";
import { enableMcpTool } from "../tools/enable-mcp.ts";
import type { Tool, ToolContext } from "../tools/types.ts";
import type { McpManager } from "./manager.ts";
import { wireMcpContext } from "./wire.ts";

describe("wireMcpContext", () => {
	test("a lazily enabled server becomes model-visible immediately under tiering", async () => {
		const registry = new ToolRegistry();
		registry.register(enableMcpTool);
		registry.setVisible(["EnableMcp"]);
		const memoryTool: Tool = {
			name: "mcp__mnemonics__retrieve",
			description: "retrieve memory",
			inputSchema: { type: "object", properties: {}, additionalProperties: false },
			readOnly: true,
			async execute() { return { content: "ok" }; },
		};
		const mcp = {
			deferredServerNames: () => ["mnemonics"],
			enableServer: async () => ({ ok: true, message: "connected mnemonics", tools: [memoryTool] }),
			promptCommands: () => [],
			serverNames: () => ["mnemonics"],
			listResources: async () => [],
			readResource: async () => ({ ok: false, content: "unused" }),
		} as unknown as McpManager;
		const ctx = {
			cwd: "/repo",
			attachVisibleTools: (names: string[]) => registry.attachVisible(names),
		} as ToolContext;

		wireMcpContext(mcp, registry, ctx);
		expect(registry.toVisibleDefinitions().map((tool) => tool.name)).toEqual(["EnableMcp"]);

		const result = await ctx.enableMcp?.("mnemonics");
		expect(result?.isError).not.toBe(true);
		expect(registry.toVisibleDefinitions().map((tool) => tool.name)).toEqual([
			"EnableMcp",
			"mcp__mnemonics__retrieve",
		]);
	});
});
