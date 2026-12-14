import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSystemPrompt } from "../prompts/system.ts";
import {
	filterInjectedMemoryFiles,
	getInstructionFiles,
	getMemoryFiles,
} from "../utils/instruction-files.ts";

test("ACP forwards raw editor text as correction userMessage", () => {
	const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
	expect(source).toContain("corrections: { userMessage: text }");
	expect(source).not.toContain(
		"corrections: { userMessage: buildUserMessage(text) }",
	);
});

test("ACP passes the session cwd into system prompt assembly", () => {
	const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
	const start = source.indexOf('case "session/new"');
	const end = source.indexOf('case "session/prompt"');
	const sessionNew = source.slice(start, end);
	expect(sessionNew).toContain("await getSystemPrompt(");
	expect(sessionNew).toContain(
		"state.model,\n\t\t\t\t\tundefined,\n\t\t\t\t\tundefined,\n\t\t\t\t\tcwd,",
	);
});

test("explicit prompt cwd controls project instructions, settings, style, and env", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-acp-prompt-cwd-"));
	const settingsDir = join(cwd, ".svelka");
	mkdirSync(settingsDir, { recursive: true });
	writeFileSync(join(cwd, "AGENTS.md"), "# TARGET_CWD_RULE\nuse-target-cwd\n");
	writeFileSync(
		join(settingsDir, "settings.json"),
		JSON.stringify({
			language: "Esperanto",
			outputStyle: {
				name: "TargetStyle",
				prompt: "TARGET_CWD_STYLE_MARKER",
				keepCodingInstructions: true,
			},
		}),
	);
	const previousSimple = process.env.SVELKA_SIMPLE;
	const previousLean = process.env.SVELKA_LEAN;
	const previousHome = process.env.HOME;
	process.env.SVELKA_SIMPLE = "0";
	process.env.SVELKA_LEAN = "0";
	// Hermetic: bound instruction discovery to the temp root (cwd's parent) so the
	// walk HOME→cwd includes cwd even when the build runs the suite under an
	// isolated HOME, and global settings cannot override the project ones.
	process.env.HOME = dirname(cwd);
	try {
		const prompt = (
			await getSystemPrompt([], "claude-sonnet-4-6", undefined, undefined, cwd)
		).join("\n\n");
		// Project instructions ride on the dynamic tail of the latest user message,
		// so the cwd must drive the instruction lookup that runQuery performs.
		const instructionFiles = getInstructionFiles(
			filterInjectedMemoryFiles(await getMemoryFiles(cwd)),
		);
		expect(instructionFiles).toContain("TARGET_CWD_RULE");
		expect(prompt).toContain("Always respond in Esperanto.");
		expect(prompt).toContain("TARGET_CWD_STYLE_MARKER");
		expect(prompt).toContain(`Primary working directory: ${cwd}`);
		expect(prompt).toContain("Claude Sonnet 4.6");
	} finally {
		if (previousSimple === undefined) delete process.env.SVELKA_SIMPLE;
		else process.env.SVELKA_SIMPLE = previousSimple;
		if (previousLean === undefined) delete process.env.SVELKA_LEAN;
		else process.env.SVELKA_LEAN = previousLean;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(cwd, { recursive: true, force: true });
	}
});
