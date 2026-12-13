import { afterEach, describe, expect, test } from "bun:test";
import { getSystemPrompt } from "./system.ts";
import { weatherTool } from "../tools/weather.ts";

const previousSimple = process.env.SIMPLE;
const previousLean = process.env.SVELKA_LEAN;

afterEach(() => {
	if (previousSimple === undefined) delete process.env.SIMPLE;
	else process.env.SIMPLE = previousSimple;
	if (previousLean === undefined) delete process.env.SVELKA_LEAN;
	else process.env.SVELKA_LEAN = previousLean;
});

describe("weather answer guidance", () => {
	test("requires live Weather data and forbids unrelated image output in SIMPLE mode", async () => {
		process.env.SIMPLE = "1";
		const prompt = (await getSystemPrompt([weatherTool], "fixture-model")).join("\n");

		expect(prompt).toContain("Weather questions");
		expect(prompt).toContain("call Weather first");
		expect(prompt).toContain("Never estimate temperatures");
		expect(prompt).toContain("Do not run image searches");
		expect(prompt).toContain("do not fabricate it");
	});

	test("includes the same guidance in lean and standard prompts", async () => {
		delete process.env.SIMPLE;
		process.env.SVELKA_LEAN = "1";
		const lean = (await getSystemPrompt([weatherTool], "fixture-model")).join("\n");
		expect(lean).toContain("# Weather questions");
		expect(lean).toContain("Do not run image searches");

		delete process.env.SVELKA_LEAN;
		const standard = (await getSystemPrompt([weatherTool], "fixture-model")).join("\n");
		expect(standard).toContain("# Weather questions");
		expect(standard).toContain("Do not run image searches");
	});

	test("keeps image search and generation opt-in in the full standard prompt", async () => {
		delete process.env.SIMPLE;
		delete process.env.SVELKA_LEAN;
		const prompt = (await getSystemPrompt([], "fixture-model")).join("\\n");
		expect(prompt).toContain("Only search/create images on explicit request");
		expect(prompt).toContain("keep them compact and inline");
	});

	test("does not advertise Weather when the tool is unavailable", async () => {
		process.env.SIMPLE = "1";
		const prompt = (await getSystemPrompt([], "fixture-model")).join("\n");
		expect(prompt).not.toContain("# Weather questions");
	});
});
