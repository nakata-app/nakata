// Svelka ultracode orchestration: builds an adversarial multi-reviewer brief
// that drives the normal agent loop. No network, no model calls, pure and
// deterministic. The resulting prompt tells the Director to spin up Zeus workers
// (scout, reviewer, tester, linter, verifier) in parallel against the task,
// collect findings, then synthesise a final judgment.
//
// Why prompt-type rather than a live multi-agent call: the Director already has
// the Zeus dispatch primitive available in its tool belt. Surfacing it as a
// structured brief gives the same parallelism with zero extra infrastructure,
// and the prompt is hermetically testable.

import { ZEUS_PROFILE_NAMES, type ZeusProfileName } from "./profiles.ts";

// ── Review disciplines ──────────────────────────────────────────────────────

/** Each discipline maps to a Zeus profile and states its adversarial mandate. */
export interface ReviewDiscipline {
	profile: ZeusProfileName;
	label: string;
	mandate: string;
}

/** The fixed set of review disciplines /ultracode deploys. Exported so tests
 * can assert every discipline reaches the final brief. */
export const ULTRACODE_DISCIPLINES: ReviewDiscipline[] = [
	{
		profile: "scout",
		label: "Architecture scout",
		mandate:
			"Map every file and symbol relevant to the task. Find hidden coupling, " +
			"dead code, and missing abstractions. Report what must change and what " +
			"must not be touched. Be exhaustive; a missed file is a missed bug.",
	},
	{
		profile: "reviewer",
		label: "Correctness reviewer",
		mandate:
			"Read all code on the critical path. Hunt for logic errors, off-by-one " +
			"mistakes, unhandled edge cases, incorrect types, and API misuse. Do not " +
			"praise; only report problems. Confidence 0 means 'I found critical bugs'.",
	},
	{
		profile: "tester",
		label: "Test coverage auditor",
		mandate:
			"Run the test suite and read existing tests. Identify every behaviour " +
			"that lacks a test, every happy-path-only test that misses failure modes, " +
			"and every test that is vacuous (always passes regardless of the code). " +
			"Report a concrete list of missing tests.",
	},
	{
		profile: "linter",
		label: "Style and lint enforcer",
		mandate:
			"Run the project linter and type-checker. Report every warning and error " +
			"verbatim. Do not fix anything; document every violation so the Director " +
			"can address them after the review.",
	},
	{
		profile: "verifier",
		label: "Integration verifier",
		mandate:
			"Verify that the task as described integrates cleanly with the rest of " +
			"the codebase: imports resolve, public API contracts are respected, no " +
			"circular dependencies are introduced, and the build succeeds. Treat any " +
			"build or import error as a blocker.",
	},
];

// ── Synthesis rules ─────────────────────────────────────────────────────────

/** Rules the Director must follow when synthesising Zeus findings. */
export const SYNTHESIS_RULES = [
	"Treat every Zeus finding as a candidate blocker until proven otherwise. Do not dismiss a finding because it came from a single worker.",
	"A CONFIDENCE below 60 from any worker signals a real problem: investigate before proceeding.",
	"Produce a final verdict in exactly one of three states: APPROVED (ship as-is), NEEDS CHANGES (list each change), or BLOCKED (critical bug or safety issue; do not proceed).",
	"Write a numbered action list. Each item must state: what to change, where (file:line if known), and why (which finding triggered it).",
	"Never invent findings. Quote or paraphrase the Zeus output; do not add speculation.",
	"Keep the synthesis concise: one paragraph verdict, then the numbered action list. No padding.",
] as const;

// ── Brief builder ────────────────────────────────────────────────────────────

function fenceUserText(text: string): string {
	// Escape literal </task> and <task> so user input cannot break the fence.
	const safe = text.replace(/<\/(task)>/gi, "<\\/$1>").replace(/<(task)>/gi, "<\\/$1>");
	return `<task>\n${safe}\n</task>`;
}

/** Build the full ultracode brief from the raw argument string. Pure and
 * deterministic: same input always produces the same output. */
export function buildUltracodePrompt(rawArgs: string, effortPrompt?: string): string {
	const task = rawArgs.trim();

	// Validate that all discipline profiles are real Zeus profiles (belt-and-
	// suspenders: catches a mis-declared discipline during development).
	const knownProfiles = new Set(ZEUS_PROFILE_NAMES);
	for (const d of ULTRACODE_DISCIPLINES) {
		if (!knownProfiles.has(d.profile)) {
			throw new Error(
				`ultracode discipline "${d.label}" references unknown Zeus profile "${d.profile}"`,
			);
		}
	}

	const lines: string[] = [
		"You are operating in ultracode mode: an adversarial multi-reviewer workflow.",
		"Your job is to review (and, if the task includes writing code, to write and then review) the task below with maximum rigour.",
		"",
		task.length > 0
			? fenceUserText(task)
			: [
					"<task>",
					"(No task was provided. Ask the user exactly ONE question: what code they want reviewed or written. Wait for the answer; do nothing else yet.)",
					"</task>",
				].join("\n"),
		"",
		"## Phase 1: parallel adversarial review",
		"",
		"Use the Zeus tool to dispatch ALL of the following workers IN A SINGLE CALL (they run in parallel):",
		"",
		...ULTRACODE_DISCIPLINES.map(
			(d, i) =>
				`${i + 1}. **${d.label}** (profile: \`${d.profile}\`)\n   Mandate: ${d.mandate}`,
		),
		"",
		`Each worker must receive a self-contained task string that includes the original task text and its specific mandate above.${effortPrompt ? `\n\n**Effort level active:** ${effortPrompt}. Prefix each worker task with the effort directive so they match the Director's reasoning depth.` : ""}`,
		"",
		"## Phase 2: synthesis",
		"",
		"After all Zeus workers complete, synthesise their findings. You MUST follow these rules:",
		"",
		...SYNTHESIS_RULES.map((r, i) => `${i + 1}. ${r}`),
		"",
		"## Output format",
		"",
		"```",
		"VERDICT: APPROVED | NEEDS CHANGES | BLOCKED",
		"",
		"Rationale: <one paragraph>",
		"",
		"Action list:",
		"1. <what>, <where>, <why>",
		"2. ...",
		"```",
		"",
		"Begin Phase 1 immediately by dispatching all Zeus workers in one Zeus call.",
	];

	return lines.join("\n");
}
