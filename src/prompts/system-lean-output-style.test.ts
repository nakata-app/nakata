// Lean mode dropped the configured output style entirely, so a user with a
// custom style silently lost it on lean models. The style is the user's
// instruction and must reach both prompt shapes.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSystemPromptSections } from "../constants/systemPromptSections.ts";
import { getSystemPrompt } from "./system.ts";

const STYLE = { name: "ship-log", prompt: "Answer in the terse voice of a ship's log." };

describe("output style in every prompt shape", () => {
	for (const variant of ["full", "lean"] as const) {
		test(`${variant}: the configured style reaches the prompt exactly once`, async () => {
			const project = mkdtempSync(join(tmpdir(), "nakata-output-style-"));
			const savedLean = process.env.SVELKA_LEAN;
			try {
				mkdirSync(join(project, ".nakata"));
				writeFileSync(join(project, ".nakata", "settings.json"), JSON.stringify({ outputStyle: STYLE }));
				process.env.SVELKA_LEAN = variant === "lean" ? "1" : "0";
				clearSystemPromptSections();
				const sections = await getSystemPrompt([], "deepseek-v4-pro", [], [], project);
				const style = sections.filter((s) => s.startsWith("# Output Style"));
				expect(style).toHaveLength(1);
				expect(style[0]).toContain(STYLE.prompt);
			} finally {
				if (savedLean === undefined) delete process.env.SVELKA_LEAN;
				else process.env.SVELKA_LEAN = savedLean;
				clearSystemPromptSections();
				rmSync(project, { recursive: true, force: true });
			}
		});
	}
});
