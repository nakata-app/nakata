import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { startupResumeRequest } from "./startup-resume.ts";

describe("TUI startup resume parsing", () => {
	test("no resume flag", () => {
		expect(startupResumeRequest(["--model", "glm-5.3"])).toEqual({
			requested: false,
			index: -1,
		});
	});

	test("bare --resume opens the picker", () => {
		expect(startupResumeRequest(["--resume"])).toEqual({
			requested: true,
			index: 0,
			selector: undefined,
		});
	});

	test("bare -r before another flag is still picker intent", () => {
		expect(startupResumeRequest(["-r", "--model", "glm-5.3"])).toEqual({
			requested: true,
			index: 0,
			selector: undefined,
		});
	});

	test("--resume selector preserves ids, prefixes, numeric seqs and external sources", () => {
		for (const selector of ["9edea520-b5c9-4bf1-a466-8c2fa60c2d0f", "9edea520", "796", "@claude"]) {
			expect(startupResumeRequest(["--resume", selector])).toEqual({
				requested: true,
				index: 0,
				selector,
			});
		}
	});

	test("TUI wiring keeps resume separate from auto-continue", () => {
		const shared = readFileSync(new URL("./shared/index.tsx", import.meta.url), "utf8");
		const entry = readFileSync(new URL("./entry.ts", import.meta.url), "utf8");
		expect(shared).not.toContain('process.argv.includes("--resume")');
		expect(shared).not.toContain('process.argv.includes("-r")');
		expect(entry).toContain("const startupResume = startupResumeRequest(process.argv.slice(2));");
		expect(entry).toContain("activateSession(startupResume.selector);");
		expect(entry).toContain("openSessionPicker();");
	});
});
