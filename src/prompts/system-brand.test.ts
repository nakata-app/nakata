import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSystemPromptSections } from "../constants/systemPromptSections.ts";
import { DEFAULT_AGENT_PROMPT, getSystemPrompt } from "./system.ts";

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

describe("Nakata system prompt identity", () => {
	test("full, lean, simple and sub-agent prompts never present the product as Svelka", async () => {
		const saved = snapshotEnv();
		const root = mkdtempSync(join(tmpdir(), "nakata-system-brand-"));
		try {
			process.env.NAKATA_RUNTIME_HOME = root;
			delete process.env.SVELKA_RUNTIME_HOME;
			for (const variant of ["full", "lean", "simple"] as const) {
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
				const prompt = sections.join("\n\n");
				expect(prompt).toContain("Nakata");
				expect(prompt).not.toMatch(/\bSvelka\b/);
				expect(prompt).not.toContain("svelka.io");
				if (variant === "full") {
					expect(prompt).toContain("NAKATA_CHECK_ID=check:oauth_callback");
					expect(prompt).not.toContain("SVELKA_CHECK_ID=check:oauth_callback");
				}
			}
			expect(DEFAULT_AGENT_PROMPT).toContain("agent for Nakata");
			expect(DEFAULT_AGENT_PROMPT).not.toMatch(/\bSvelka\b/);
		} finally {
			clearSystemPromptSections();
			restoreEnv(saved);
			rmSync(root, { recursive: true, force: true });
		}
	});
});
