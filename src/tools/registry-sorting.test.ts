import { expect, test } from "bun:test";
import { ToolRegistry } from "./registry.ts";
import { getSystemPrompt } from "../prompts/system.ts";
import type { Tool } from "./types.ts";

function fakeTool(name: string): Tool {
	return {
		name,
		description: `Description for ${name}`,
		inputSchema: { type: "object", properties: {} },
		readOnly: true,
		execute: async () => ({ content: "ok" }),
	};
}

test("ToolRegistry toDefinitions and toVisibleDefinitions always sort tools deterministically by name", () => {
	const registry = new ToolRegistry();
	registry.register(fakeTool("Zebra"));
	registry.register(fakeTool("Apple"));
	registry.register(fakeTool("Mango"));
	registry.register(fakeTool("Banana"));

	const defs = registry.toDefinitions();
	expect(defs.map((d) => d.name)).toEqual(["Apple", "Banana", "Mango", "Zebra"]);

	registry.setVisible(["Zebra", "Apple", "Banana"]);
	const visible = registry.toVisibleDefinitions();
	expect(visible.map((d) => d.name)).toEqual(["Apple", "Banana", "Zebra"]);
});

test("getSystemPrompt produces 100% byte-identical tool inventory regardless of tool input order", async () => {
	const toolsA = [fakeTool("Zebra"), fakeTool("Apple"), fakeTool("Banana")];
	const toolsB = [fakeTool("Banana"), fakeTool("Zebra"), fakeTool("Apple")];

	const promptA = (await getSystemPrompt(toolsA, "test-model")).join("\n\n");
	const promptB = (await getSystemPrompt(toolsB, "test-model")).join("\n\n");

	expect(promptA).toBe(promptB);
});
