#!/usr/bin/env bun

// Smoke test: the default system prompt must include CLI response-format
// discipline. Without this, model replies drift into loose prose even though the
// TUI can render markdown lists and numbered steps.

import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setNakataEnv } from "../src/compat/nakata-env.ts";
import { clearSystemPromptSections } from "../src/constants/systemPromptSections.ts";
import { getSystemPrompt } from "../src/prompts/system.ts";

// The smoke must exercise the FULL prompt, not the lean budget variant: the
// Voice / security / verification / wire sections are dropped under SVELKA_LEAN
// by design, so a lean-flagged shell would fail these checks for the wrong
// reason. Pin the env for the duration of this test.
const savedLean = process.env.SVELKA_LEAN;
const savedNakataLean = process.env.NAKATA_LEAN;
const savedSimple = process.env.SVELKA_SIMPLE;
const savedMemoryBudget = process.env.SVELKA_MEMORY_BUDGET;
const savedInstructionBudget = process.env.SVELKA_INSTRUCTION_BUDGET;
delete process.env.SVELKA_LEAN;
delete process.env.NAKATA_LEAN;
delete process.env.SVELKA_SIMPLE;

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const sections = await getSystemPrompt([], "deepseek-v4-pro");
const prompt = sections.join("\n\n");
clearSystemPromptSections();
const wirePrompt = (
	await getSystemPrompt(
		[
			{
				name: "WireSend",
			},
		],
		"deepseek-v4-pro",
	)
).join("\n\n");

check("system prompt contains Voice section", prompt.includes("# Voice"));
check(
	"security ground rules mention destructive-security refusal boundary",
	prompt.includes("Decline requests aimed at destruction, denial-of-service, mass exploitation"),
);
check(
	"tool discipline batches independent calls into one response",
	prompt.includes("Batch independent tool calls into one response"),
);
check(
	"prompt requires verification after every tool call",
	prompt.includes("Nakata never reports completion without proof"),
);
check(
	"thinking discipline limits progress prose to phase changes, not per-tool narration",
	prompt.includes("do not announce each tool call"),
);
// 3871d9af5 (2026-12-06) replaced the "always structured markdown" wording
// with the calmer "structure only when it genuinely helps" contract.
check("default prompt tells the model to keep structure purposeful", prompt.includes("use headings, lists, or tables only when structure genuinely improves clarity"));
check("default prompt anchors on CommonMark/GFM rendering", prompt.includes("monospace font using CommonMark / GitHub-flavored markdown"));
// The live prompt also pins the converse: no formatting chrome on short answers.
check("default prompt avoids unnecessary formatting chrome on short answers", prompt.includes("without unnecessary headings or formatting chrome on short answers"));
check("default prompt favors direct prose by default", prompt.includes("Write clean, direct prose by default"));
check("default prompt directs sparing deliberate bold usage", prompt.includes("Use **bold** sparingly"));
check(
	"default prompt directs sparing deliberate bold usage",
	prompt.includes("Use **bold** sparingly"),
);
// Lean drops the Voice section by design, but its inline core carries a compact
// bold directive; pin both paths so neither entrypoint loses the behaviour.
// NAKATA_* is authoritative in nakataEnv; set both so an inherited NAKATA_LEAN=0
// from the deploy pre-test env cannot silently disable the lean path.
setNakataEnv("LEAN", "1");
const leanPrompt = (await getSystemPrompt([], "deepseek-v4-pro")).join("\n\n");
clearSystemPromptSections();
if (savedLean !== undefined) process.env.SVELKA_LEAN = savedLean; else delete process.env.SVELKA_LEAN;
if (savedNakataLean !== undefined) process.env.NAKATA_LEAN = savedNakataLean; else delete process.env.NAKATA_LEAN;
check(
	"lean prompt keeps a compact bold directive",
	leanPrompt.includes("Bold sparingly for the load-bearing phrase"),
);
check(
	"Wire coordination requires an online session-bound peer",
	wirePrompt.includes("Only an online, session-bound peer can authorize a commit or overwrite"),
);
check(
	"missing Wire reply is explicitly not approval",
	wirePrompt.includes("No reply is not approval"),
);

// Keep the built-in contract lean independently of project AGENTS.md and
// persistent memory. This catches accidental duplication in the static prompt
// without making the smoke depend on the caller's repository or home state.
const budgetCwd = mkdtempSync(join(tmpdir(), "svelka-prompt-budget-"));
mkdirSync(join(budgetCwd, ".svelka"), { recursive: true });
writeFileSync(
	join(budgetCwd, ".svelka", "settings.json"),
	JSON.stringify({
		outputStyle: {
			name: "Budget",
			prompt: "x",
			keepCodingInstructions: true,
		},
	}),
);
process.env.SVELKA_MEMORY_BUDGET = "1";
process.env.SVELKA_INSTRUCTION_BUDGET = "1";
try {
	const corePrompt = (
		await getSystemPrompt([], "deepseek-v4-pro", undefined, undefined, budgetCwd)
	).join("\n\n");
	// The prompt embeds the working directory, so an absolute temp path would
	// shift the measurement with the harness environment. Normalize it out: the
	// budget guards prompt CONTENT, not the length of the checkout path.
	const measuredCore = corePrompt
		.split(budgetCwd)
		.join("<cwd>")
		.split(process.env.HOME ?? "\u0000")
		.join("~");
	check(
		`static full prompt stays within the 21k-character core budget (measured ${measuredCore.length})`,
		measuredCore.length <= 21_000,
	);
} finally {
	rmSync(budgetCwd, { recursive: true, force: true });
}

// Every long-lived entrypoint owns a cwd that can differ from process.cwd().
// Pin explicit forwarding so sub-agents cannot silently fall back to the
// process directory and load the wrong instructions/settings.
const root = join(import.meta.dir, "..");
const headlessSource = readFileSync(join(root, "src/cli/headless.ts"), "utf8");
const tuiSource = readFileSync(join(root, "src/tui2/shared/index.tsx"), "utf8");
const peerSource = readFileSync(join(root, "src/peer-mcp/runtime.ts"), "utf8");
const ctxCwdPrompt =
	/getSystemPrompt\(\s*(?:registry\.to(?:Visible)?Definitions\(\)|subTools),\s*providerConfig\.model,\s*undefined,\s*(?:undefined|mcp\.promptConnections\(\)),\s*ctx\.cwd(?:,\s*(?:discoveredSkills|skillRegistry\.all\(\)))?(?:,\s*\{[^}]*\})?,?\s*\)/gs;
check(
	"headless forwards ctx.cwd to both root and sub-agent prompts",
	(headlessSource.match(ctxCwdPrompt) ?? []).length === 2,
);
ctxCwdPrompt.lastIndex = 0;
check(
	"TUI forwards ctx.cwd to both root and sub-agent prompts",
	(tuiSource.match(ctxCwdPrompt) ?? []).length === 2,
);
check(
	"peer sub-agent forwards its session cwd to prompt assembly",
	/getSystemPrompt\(\s*subTools,\s*providerConfig\.model,\s*undefined,\s*undefined,\s*cwd(?:,\s*undefined,\s*\{[^}]*\})?,?\s*\)/s.test(
		peerSource,
	),
);

console.error(`\nsmoke-system-prompt-format: ${pass} passed, ${fail} failed`);
// Restore the caller's env (best-effort; the smoke is a child process anyway).
if (savedLean !== undefined) process.env.SVELKA_LEAN = savedLean;
else delete process.env.SVELKA_LEAN;
if (savedNakataLean !== undefined) process.env.NAKATA_LEAN = savedNakataLean;
else delete process.env.NAKATA_LEAN;
if (savedSimple !== undefined) process.env.SVELKA_SIMPLE = savedSimple;
else delete process.env.SVELKA_SIMPLE;
if (savedMemoryBudget !== undefined) process.env.SVELKA_MEMORY_BUDGET = savedMemoryBudget;
else delete process.env.SVELKA_MEMORY_BUDGET;
if (savedInstructionBudget !== undefined) process.env.SVELKA_INSTRUCTION_BUDGET = savedInstructionBudget;
else delete process.env.SVELKA_INSTRUCTION_BUDGET;
process.exit(fail === 0 ? 0 : 1);
