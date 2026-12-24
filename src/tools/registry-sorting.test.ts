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

test("attachVisible appends newly revealed tools in deterministic order without shifting existing prefix", () => {
	const registry = new ToolRegistry();
	for (const name of ["Zebra", "Apple", "Banana", "Avocado", "Date", "Cherry"]) {
		registry.register(fakeTool(name));
	}

	registry.setVisible(["Zebra", "Apple", "Banana", "Apple"]);
	expect(registry.toVisibleDefinitions().map((d) => d.name)).toEqual([
		"Apple",
		"Banana",
		"Zebra",
	]);

	// Mid-session ToolSearch/EnableMcp reveals tools that sort BEFORE "Zebra".
	// Previously visible indices 0..2 must remain byte-identical to preserve KV cache.
	registry.attachVisible(["Date", "Avocado", "Apple", "Unknown"]);
	expect(registry.toVisibleDefinitions().map((d) => d.name)).toEqual([
		"Apple",
		"Banana",
		"Zebra",
		"Avocado",
		"Date",
	]);

	// Second attach appends after the first batch, leaving 0..4 untouched.
	registry.attachVisible(["Cherry", "Avocado"]);
	expect(registry.toVisibleDefinitions().map((d) => d.name)).toEqual([
		"Apple",
		"Banana",
		"Zebra",
		"Avocado",
		"Date",
		"Cherry",
	]);

	// Resetting visibility restores sorted initial order; clearing shows full sorted list.
	registry.setVisible(["Cherry", "Avocado"]);
	expect(registry.toVisibleDefinitions().map((d) => d.name)).toEqual([
		"Avocado",
		"Cherry",
	]);
	registry.clearVisible();
	expect(registry.toVisibleDefinitions().map((d) => d.name)).toEqual([
		"Apple",
		"Avocado",
		"Banana",
		"Cherry",
		"Date",
		"Zebra",
	]);
});
