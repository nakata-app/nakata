import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSystemPromptSections } from "../constants/systemPromptSections.ts";
import { getSystemPrompt } from "./system.ts";

const ENV_KEYS = [
	"NAKATA_SIMPLE",
	"SVELKA_SIMPLE",
	"NAKATA_LEAN",
	"SVELKA_LEAN",
	"NAKATA_RUNTIME_HOME",
	"SVELKA_RUNTIME_HOME",
] as const;

async function buildPrompt(variant: "full" | "lean" | "simple"): Promise<string> {
	const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
	const root = mkdtempSync(join(tmpdir(), "nakata-no-autostart-"));
	try {
		process.env.NAKATA_RUNTIME_HOME = root;
		delete process.env.SVELKA_RUNTIME_HOME;
		process.env.NAKATA_LEAN = variant === "lean" ? "1" : "0";
		process.env.NAKATA_SIMPLE = variant === "simple" ? "1" : "0";
		delete process.env.SVELKA_LEAN;
		delete process.env.SVELKA_SIMPLE;
		clearSystemPromptSections();
		const sections = await getSystemPrompt(
			[{ name: "UpdateWorkState" }, { name: "SetGoal" }],
			"deepseek-v4-pro",
			[],
			undefined,
			root,
		);
		return sections.join("\n\n");
	} finally {
		clearSystemPromptSections();
		for (const key of ENV_KEYS) {
			const v = saved[key];
			if (v === undefined) delete process.env[key];
			else process.env[key] = v;
		}
		rmSync(root, { recursive: true, force: true });
	}
}

describe("Nakata system prompt explicit-prompt boundary", () => {
	for (const variant of ["full", "lean", "simple"] as const) {
		test(`${variant} prompt forbids finding or starting tasks without an explicit user prompt`, async () => {
			const prompt = await buildPrompt(variant);
			expect(prompt).toContain("without an explicit user prompt");
			expect(prompt).not.toContain("Interpret vague requests as engineering tasks");
		});
	}
});
