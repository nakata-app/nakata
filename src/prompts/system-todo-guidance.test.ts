import { afterEach, describe, expect, test } from "bun:test";
import { clearSystemPromptSections } from "../constants/systemPromptSections.ts";
import { getSystemPrompt } from "./system.ts";

afterEach(() => {
	clearSystemPromptSections();
});

describe("system prompt task/todo tool selection", () => {
	test("prefers TodoWrite over deferred TaskCreate when both are registered", async () => {
		const prompt = (
			await getSystemPrompt(
				[{ name: "TaskCreate" }, { name: "TodoWrite" }],
				"deepseek-v4-pro",
			)
		).join("\n\n");
		expect(prompt).toContain("open a live checklist with TodoWrite alongside your first tool call");
		expect(prompt).not.toContain("open a live checklist with TaskCreate");
	});

	test("falls back to TaskCreate when TodoWrite is unavailable", async () => {
		const prompt = (
			await getSystemPrompt([{ name: "TaskCreate" }], "deepseek-v4-pro")
		).join("\n\n");
		expect(prompt).toContain("open a live checklist with TaskCreate alongside your first tool call");
	});

	test("omits todo checklist guidance when neither tool is registered", async () => {
		const prompt = (
			await getSystemPrompt([{ name: "Read" }], "deepseek-v4-pro")
		).join("\n\n");
		expect(prompt).not.toContain("open a live checklist with");
	});
});
