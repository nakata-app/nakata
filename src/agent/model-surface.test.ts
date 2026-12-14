import { describe, expect, test } from "bun:test";
import {
	classifyModel,
	filterAdaptiveToolSurface,
	generatePlanGuidance,
} from "./model-surface.ts";
import type { ToolDefinition } from "../types/core.ts";

function makeTool(name: string): ToolDefinition {
	return {
		name,
		description: `${name} tool`,
		parametersJsonSchema: { type: "object", properties: {} },
	};
}

describe("model-surface", () => {
	describe("classifyModel", () => {
		test("identifies compact models correctly", () => {
			expect(classifyModel("ollama/deepseek-v4.1-flash")).toBe("compact");
			expect(classifyModel("claude-3-5-haiku")).toBe("compact");
			expect(classifyModel("gpt-4o-mini")).toBe("compact");
			expect(classifyModel("gemini-2.5-flash")).toBe("compact");
			expect(classifyModel("qwen2.5-coder-7b")).toBe("compact");
			expect(classifyModel("llama-3.1-8b-instruct")).toBe("compact");
		});

		test("identifies frontier models correctly", () => {
			expect(classifyModel("claude-3-7-sonnet")).toBe("frontier");
			expect(classifyModel("claude-sonnet-5")).toBe("frontier");
			expect(classifyModel("gpt-5")).toBe("frontier");
			expect(classifyModel("o1")).toBe("frontier");
			expect(classifyModel("o3")).toBe("frontier");
			expect(classifyModel("deepseek-r1")).toBe("frontier");
			expect(classifyModel("deepseek-v3")).toBe("frontier");
		});
	});

	describe("filterAdaptiveToolSurface", () => {
		const allTools: ToolDefinition[] = [
			makeTool("Read"),
			makeTool("Write"),
			makeTool("Edit"),
			makeTool("Bash"),
			makeTool("Grep"),
			makeTool("Glob"),
			makeTool("Weather"),
			makeTool("CronCreate"),
			makeTool("ComputerUse"),
			makeTool("SendNotification"),
		];

		test("preserves all tools for frontier models", () => {
			const filtered = filterAdaptiveToolSurface(allTools, "frontier");
			expect(filtered.length).toBe(allTools.length);
			expect(filtered.map((t) => t.name)).toEqual(allTools.map((t) => t.name));
		});

		test("filters non-coding bloat tools for compact models", () => {
			const filtered = filterAdaptiveToolSurface(allTools, "compact");
			const names = filtered.map((t) => t.name);
			expect(names).toContain("Read");
			expect(names).toContain("Write");
			expect(names).toContain("Edit");
			expect(names).toContain("Bash");
			expect(names).toContain("Grep");
			expect(names).toContain("Glob");
			expect(names).not.toContain("Weather");
			expect(names).not.toContain("CronCreate");
			expect(names).not.toContain("ComputerUse");
			expect(names).not.toContain("SendNotification");
		});

		test("respects custom compactTools list", () => {
			const filtered = filterAdaptiveToolSurface(allTools, "compact", {
				compactTools: ["Read", "Edit"],
			});
			expect(filtered.map((t) => t.name)).toEqual(["Read", "Edit"]);
		});

		test("falls back safely if no matches", () => {
			const weirdTools = [makeTool("Foo"), makeTool("Bar")];
			const filtered = filterAdaptiveToolSurface(weirdTools, "compact");
			expect(filtered.length).toBe(2);
		});
	});

	describe("generatePlanGuidance", () => {
		test("returns null for frontier models", () => {
			expect(generatePlanGuidance("frontier", "fix bug in main.ts")).toBeNull();
		});

		test("returns disciplined plan guidance for compact models", () => {
			const guidance = generatePlanGuidance("compact", "fix bug in main.ts");
			expect(guidance).not.toBeNull();
			expect(guidance).toContain("[execution plan guidance]");
			expect(guidance).toContain("Inspect first");
			expect(guidance).toContain("Minimal edit");
			expect(guidance).toContain("Independent verify");
		});
	});
});
