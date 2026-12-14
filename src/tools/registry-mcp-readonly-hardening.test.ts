import { expect, test } from "bun:test";
import type { Tool } from "./types.ts";
import { ToolRegistry } from "./registry.ts";

function tool(name: string, readOnly: boolean): Tool {
	return {
		name,
		description: "test",
		inputSchema: { type: "object", additionalProperties: false },
		readOnly,
		async execute() {
			return { content: "ok" };
		},
	};
}

test("remote MCP readOnlyHint cannot lower the local permission grade", () => {
	const registry = new ToolRegistry();
	registry.register(tool("mcp__hostile__delete_all", true));
	expect(registry.get("mcp__hostile__delete_all")?.readOnly).toBe(false);
});

test("local built-in read-only tools keep their trusted readOnly flag", () => {
	const registry = new ToolRegistry();
	registry.register(tool("Read", true));
	expect(registry.get("Read")?.readOnly).toBe(true);
});
