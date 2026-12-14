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

function snapshotEnv(): Record<string, string | undefined> {
	return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Record<string, string | undefined>): void {
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

async function buildPrompt(variant: "full" | "lean" | "simple"): Promise<string> {
	const saved = snapshotEnv();
	const root = mkdtempSync(join(tmpdir(), "nakata-dirty-work-"));
	try {
		process.env.NAKATA_RUNTIME_HOME = root;
		delete process.env.SVELKA_RUNTIME_HOME;
		process.env.NAKATA_LEAN = variant === "lean" ? "1" : "0";
		process.env.NAKATA_SIMPLE = variant === "simple" ? "1" : "0";
		delete process.env.SVELKA_LEAN;
		delete process.env.SVELKA_SIMPLE;
		clearSystemPromptSections();
		const sections = await getSystemPrompt(
			[{ name: "SetGoal" }],
			"deepseek-v4-pro",
			[],
			undefined,
			root,
		);
		return sections.join("\n\n");
	} finally {
		clearSystemPromptSections();
		restoreEnv(saved);
		rmSync(root, { recursive: true, force: true });
	}
}

describe("Nakata system prompt dirty-work rule", () => {
	for (const variant of ["full", "lean", "simple"] as const) {
		test(`${variant} prompt states that dirty state is never left behind`, async () => {
			const prompt = await buildPrompt(variant);
			expect(prompt).toContain("<dirty_work>");
			expect(prompt).toContain("Dirty state is never left behind");
			expect(prompt).toMatch(/the moment you SEE it, it is yours/);
			expect(prompt).toMatch(/Never end a turn with a known problem you observed still unfixed/);
		});
	}

	test("full prompt no longer tells the model to ignore dirty files", async () => {
		const prompt = await buildPrompt("full");
		expect(prompt).not.toContain(
			"because you discover unrelated bugs, dirty files, cleanup opportunities",
		);
		expect(prompt).toContain(
			"Do not silently switch objectives because you discover unrelated bugs, cleanup opportunities",
		);
	});
});
