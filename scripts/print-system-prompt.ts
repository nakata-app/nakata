#!/usr/bin/env bun
// Render the deterministic startup prompt used by the CLI: base system prompt
// plus discovered skill metadata and the shared runtime/lifecycle tail.
//
// Intentionally excluded: live MCP server instructions/deferred MCP state,
// --append-system-prompt / --json-schema run flags, and turn-time Mnemonics,
// correction, injection, verification, or evolution additions. For the exact
// provider-bound prompt of a real turn, set SVELKA_DEBUG_PROMPT_FILE on that run.
//
// Usage: bun run scripts/print-system-prompt.ts [model]

import { buildRegistry } from "../src/cli/registry-setup.ts";
import { appendSharedPromptSections } from "../src/prompts/shared-sections.ts";
import { getSystemPrompt } from "../src/prompts/system.ts";
import { buildSkillRegistry } from "../src/skills/index.ts";

const model = process.argv[2] ?? "deepseek-v4-pro";
const cwd = process.cwd();
const tools = buildRegistry().toDefinitions();
const skills = buildSkillRegistry(cwd);
const base = (
	await getSystemPrompt(tools, model, undefined, undefined, cwd)
).join("\n\n");
const assembled = await appendSharedPromptSections(
	base,
	skills.all(),
	[],
	cwd,
);
process.stdout.write(assembled);
