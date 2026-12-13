// Svelka Dynamic Workflow, live multi-stage orchestration.
//
// The scripted Workflow tool runs JS with agent()/pipeline()/parallel()/
// phase(). Svelka can't run arbitrary scripts, but it CAN run the SAME patterns
// via a live orchestrator: decompose → fan-out per stage → gather → next stage.
//
// Patterns (presets):
//   code-review , adversarial 5-discipline review → verdict + action list
//   research    , fan-out search → deep-read → synthesize cited report
//   implement   , scaffold → build → test → verify → report
//   audit       , scan → analyze → exploit-check → report
//   general     , auto-decompose (Director picks shape at runtime)
//
// Each pattern defines:
//   - phases (ordered)
//   - per phase: worker profiles + parallel/serial dispatch
//   - synthesis rules
//   - output format
//
// The Director executes this as a multi-turn orchestration, feeding each phase's
// output into the next. All workers are Zeus (read-only); writes stay with Director.

import {
	ZEUS_PROFILES,
	ZEUS_PROFILE_NAMES,
	MAX_ZEUS_PER_DISPATCH,
	type ZeusProfileName,
} from "./profiles.ts";
import { ULTRACODE_DISCIPLINES, SYNTHESIS_RULES } from "./ultracode.ts";

// ── Pattern types ─────────────────────────────────────────────────────────────

export type WorkflowPattern = "code-review" | "research" | "implement" | "audit" | "general";

export interface WorkflowPhase {
	name: string;
	/** MAP = parallel Zeus workers, REDUCE = Director synthesis step. */
	type: "map" | "reduce";
	/** For map phases: which workers + their mandates. */
	workers?: { profile: ZeusProfileName; mandate: string }[];
	/** For reduce phases: synthesis instructions. */
	instructions?: string;
	/** Max concurrency (default: MAX_ZEUS_PER_DISPATCH). */
	maxWorkers?: number;
}

export interface WorkflowPatternDef {
	name: WorkflowPattern;
	description: string;
	/** Use case hint shown in /workflow help. */
	useWhen: string;
	phases: WorkflowPhase[];
	/** Final output format template. */
	outputFormat: string;
	/** Max total phases (runaway guard). */
	maxPhases: number;
}

// ── Pattern definitions ───────────────────────────────────────────────────────

const PATTERNS: Record<WorkflowPattern, WorkflowPatternDef> = {
	"code-review": {
		name: "code-review",
		description: "Adversarial multi-reviewer: 5 parallel disciplines → verdict + action list",
		useWhen: "code review, PR audit, bug hunt, refactor safety check",
		phases: [
			{
				name: "Adversarial Review",
				type: "map",
				workers: ULTRACODE_DISCIPLINES.map((d) => ({
					profile: d.profile,
					mandate: d.mandate,
				})),
				maxWorkers: 5,
			},
			{
				name: "Synthesis",
				type: "reduce",
				instructions: [
					"Synthesize all worker findings into a verdict.",
					...SYNTHESIS_RULES,
				].join(" "),
			},
		],
		outputFormat: [
			"VERDICT: APPROVED | NEEDS CHANGES | BLOCKED",
			"Rationale: <one paragraph>",
			"Action list:",
			"1. <what> @ <where>, <why>",
			"2. ...",
		].join("\n"),
		maxPhases: 2,
	},

	research: {
		name: "research",
		description: "Fan-out search → deep-read → adversarial verify → cited report",
		useWhen: "deep research, fact-checking, multi-source investigation, technology evaluation",
		phases: [
			{
				name: "Broad Search",
				type: "map",
				workers: [
					{ profile: "webscout", mandate: "Search broadly for authoritative sources on the topic. Return URLs + key claims." },
					{ profile: "searcher", mandate: "Search the local codebase/docs for any existing knowledge, decisions, or references." },
				],
				maxWorkers: 2,
			},
			{
				name: "Deep Read",
				type: "map",
				workers: [
					{ profile: "reader", mandate: "Deep-read the most promising sources found in Phase 1. Extract exact quotes, data points, version numbers. Never paraphrase a claim without citing the source." },
					{ profile: "webscout", mandate: "Fetch the top sources from Phase 1 in full. Report verbatim key passages." },
				],
				maxWorkers: 3,
			},
			{
				name: "Adversarial Verify",
				type: "map",
				workers: [
					{ profile: "verifier", mandate: "Try to REFUTE every major finding from Phase 2. Search for counter-evidence, alternative interpretations, and contradictory sources. Default to 'refuted' if evidence is weak." },
					{ profile: "webscout", mandate: "Search specifically for criticisms, rebuttals, and counter-claims to the findings from Phase 2." },
				],
				maxWorkers: 3,
			},
			{
				name: "Synthesize Report",
				type: "reduce",
				instructions: "Merge the verified findings into a cited report. Drop any claim that was refuted in Phase 3. Sort by confidence. Flag speculation vs verified fact. Include sources as markdown links.",
			},
		],
		outputFormat: [
			"# <topic>",
			"",
			"## Verified Findings",
			"- [VERIFIED] <finding>, <source>",
			"- ...",
			"",
			"## Speculative / Unconfirmed",
			"- [GUESS] <finding>, <reasoning>",
			"",
			"## Refuted Claims",
			"- <claim that was checked and disproven>",
			"",
			"## Sources",
			"- <title> (<url>)",
		].join("\n"),
		maxPhases: 4,
	},

	implement: {
		name: "implement",
		description: "Scaffold → build → test → verify → report",
		useWhen: "new feature implementation, refactoring with safety checks",
		phases: [
			{
				name: "Scout & Plan",
				type: "map",
				workers: [
					{ profile: "scout", mandate: "Map ALL files that will be touched. Identify existing patterns to follow. Find coupling risks." },
					{ profile: "searcher", mandate: "Search for similar implementations in the codebase to use as reference." },
				],
				maxWorkers: 2,
			},
			{
				name: "Implementation",
				type: "reduce",
				instructions: "Write the implementation following the plan from Phase 1. Use existing patterns. Make surgical edits only.",
			},
			{
				name: "Test & Lint",
				type: "map",
				workers: [
					{ profile: "tester", mandate: "Run the test suite. Check that new code has test coverage. Report failing tests verbatim." },
					{ profile: "linter", mandate: "Run linter and type-checker. Report every violation." },
				],
				maxWorkers: 2,
			},
			{
				name: "Verify",
				type: "map",
				workers: [
					{ profile: "verifier", mandate: "Verify the implementation integrates correctly: imports resolve, no circular deps, build succeeds, public APIs respected. Report blockers as errors." },
					{ profile: "reviewer", mandate: "Review the new code for bugs, edge cases, and logic errors. Report every problem found." },
				],
				maxWorkers: 2,
			},
			{
				name: "Final Report",
				type: "reduce",
				instructions: "Synthesize Phases 3-4 findings. Fix any issues yourself. Report: what was done, what was fixed, what remains.",
			},
		],
		outputFormat: [
			"IMPLEMENTATION: <what was built>",
			"Files changed:",
			"- <file>, <change description>",
			"Test results: <pass/fail/count>",
			"Lint: <clean / N issues fixed>",
			"Verification: <pass / issues found and resolved>",
		].join("\n"),
		maxPhases: 5,
	},

	audit: {
		name: "audit",
		description: "Security scan → vulnerability analysis → report",
		useWhen: "security audit, supply chain check, secret scan, permission review",
		phases: [
			{
				name: "Security Scan",
				type: "map",
				workers: [
					{ profile: "searcher", mandate: "Search for secrets, tokens, API keys, passwords, and private keys hardcoded in the codebase. Report file:line for each." },
					{ profile: "scout", mandate: "Map all dependency imports, external API calls, and network access points. Report the attack surface." },
					{ profile: "reviewer", mandate: "Read auth, permission, and input-validation code. Find missing checks, injection points, and trust-boundary violations." },
				],
				maxWorkers: 3,
			},
			{
				name: "Deep Analysis",
				type: "map",
				workers: [
					{ profile: "verifier", mandate: "Verify each finding from Phase 1: reproduce the vulnerable path, confirm it is exploitable. Report only confirmed issues." },
					{ profile: "webscout", mandate: "Check each dependency from Phase 1 against known CVE databases. Report version + CVE IDs." },
				],
				maxWorkers: 2,
			},
			{
				name: "Audit Report",
				type: "reduce",
				instructions: "Produce a security audit report. Critical issues first. Each issue: severity (CRITICAL/HIGH/MEDIUM/LOW), description, file:line, remediation, CVE if applicable.",
			},
		],
		outputFormat: [
			"# Security Audit: <scope>",
			"",
			"## Critical",
			"- <description> @ <file:line>, Fix: <remediation>",
			"",
			"## High",
			"- ...",
			"",
			"## Medium",
			"- ...",
			"",
			"## Low / Informational",
			"- ...",
			"",
			"## Dependency CVEs",
			"- <package> <version>: <CVE-ID> (<severity>)",
		].join("\n"),
		maxPhases: 3,
	},

	general: {
		name: "general",
		description: "Auto-decompose the goal into stages; Director picks shape at runtime",
		useWhen: "any multi-step task that doesn't fit the presets above",
		phases: [], // Director designs at runtime
		outputFormat: "WORKFLOW: <goal>\nPlan: <stages>\nResult: <deliverable>\nFollow-ups: <next steps>",
		maxPhases: 6,
	},
};/** Validate a pattern name string. */
export function isValidPattern(name: string): name is WorkflowPattern {
	return Object.prototype.hasOwnProperty.call(PATTERNS, name);
}
// ── Prompt builder (like ultracode's buildUltracodePrompt) ────────────────────

function fenceGoal(text: string): string {
	const safe = text.replace(/<\/(goal)>/gi, "<\\/$1>").replace(/<(goal)>/gi, "<\\/$1>");
	return `<goal>\n${safe}\n</goal>`;
}

function buildPhaseBlock(phase: WorkflowPhase, index: number): string {
	const lines: string[] = [];
	const label = phase.type === "map"
		? `MAP (parallel Zeus workers)`
		: `REDUCE (Director synthesis)`;

	lines.push(`### Stage ${index + 1}: ${phase.name} [${label}]`);

	if (phase.type === "map" && phase.workers) {
		lines.push("");
		lines.push("Dispatch these Zeus workers IN ONE PARALLEL CALL:");
		lines.push("");
		phase.workers.forEach((w, i) => {
			lines.push(`${i + 1}. **${w.profile}**, ${w.mandate}`);
		});
		lines.push("");
		lines.push(`Max ${phase.maxWorkers ?? MAX_ZEUS_PER_DISPATCH} workers. Each worker gets the original goal + its mandate above.`);
	} else if (phase.type === "reduce" && phase.instructions) {
		lines.push("");
		lines.push(phase.instructions);
	}

	return lines.join("\n");
}

/**
 * Build the full workflow brief. Like buildUltracodePrompt but dynamic:
 * the pattern defines the phases, the Director executes them in order.
 */
export function buildWorkflowPrompt(rawArgs: string, patternName?: string, effortPrompt?: string): string {
	const goal = rawArgs.trim();
	const pattern = patternName && isValidPattern(patternName)
		? PATTERNS[patternName]
		: PATTERNS.general;

	const isGeneral = pattern.name === "general";

	const effortNote = effortPrompt ? `\n\n**Active effort directive:** Prefix every worker task with: "${effortPrompt.trim()}". This ensures all workers match the Director's reasoning depth.` : "";
	const lines: string[] = [
		isGeneral
			? "You are operating in dynamic workflow mode: design AND execute a multi-stage orchestration."
			: `You are operating in **${pattern.name}** workflow mode: ${pattern.description}.`,
		...(effortPrompt ? [effortNote] : []),
		"",
		goal.length > 0
			? fenceGoal(goal)
			: [
					"<goal>",
					"(No goal provided. Ask the user: what goal should this workflow accomplish? Wait for answer.)",
					"</goal>",
				].join("\n"),
		"",
	];

	if (isGeneral) {
		// General pattern: Director designs phases at runtime
		lines.push("## Phase 1: PLAN");
		lines.push("");
		lines.push(`Decompose the goal into 2-${pattern.maxPhases} ordered stages.`);
		lines.push("MAP stage = parallel Zeus workers. REDUCE stage = you synthesize.");
		lines.push("");
		lines.push("Available workers:");
		for (const name of ZEUS_PROFILE_NAMES) {
			const p = ZEUS_PROFILES[name];
			lines.push(`- \`${name}\` (${p.tools.join(", ")}): max ${p.maxTurns} turns`);
		}
		lines.push("");
		lines.push("Write the plan. Then execute each stage in order.");
		lines.push("");
		lines.push("## Phase 2: EXECUTE");
		lines.push("");
		lines.push("Run stages in order. MAP stages: dispatch all workers in ONE Zeus call.");
		lines.push("Feed each stage the distilled output of prior stages.");
		lines.push("Workers cannot write files. You handle writes between stages.");
		lines.push(`Confidence < 60 = investigate, don't trust. Stop early if goal is met or impossible.`);
	} else {
		// Preset pattern: phases are pre-defined
		lines.push("## Execution Plan");
		lines.push("");
		lines.push("Execute these phases IN ORDER. Each phase consumes the output of prior phases.");
		lines.push("");

		pattern.phases.forEach((phase, i) => {
			lines.push(buildPhaseBlock(phase, i));
			lines.push("");
		});
	}

	// Output format
	lines.push("## Output Format");
	lines.push("");
	lines.push("After all phases complete, produce the final result in this format:");
	lines.push("");
	lines.push("```");
	lines.push(pattern.outputFormat);
	lines.push("```");
	lines.push("");

	if (isGeneral) {
		lines.push("Begin Phase 1 now: design the pipeline before dispatching any worker.");
	} else {
		lines.push(`Begin "${pattern.phases[0]?.name ?? 'Phase 1'}" now.`);
	}

	return lines.join("\n");
}// ── Ultra-effort workflow brief (auto-orchestration, no explicit /workflow) ──

/** Max stages an ultra-effort workflow may plan. */
export const MAX_WORKFLOW_STAGES = 6;

/** One-line purpose hint per Zeus profile, surfaced in the worker catalogue. */
const PROFILE_PURPOSE: Record<ZeusProfileName, string> = {
	scout: "map the files and symbols a stage touches; find coupling and dead code",
	reader: "read specific files in depth and report their contents",
	searcher: "locate strings and patterns across the tree, fast",
	tester: "run the test suite and report which tests fail and why",
	linter: "run the linter / type-checker and report every violation verbatim",
	webscout: "research external docs, APIs, and version facts on the web",
	verifier: "verify the build and integration: run commands, read their output",
	reviewer: "read code on the critical path and hunt for bugs",
	editor: "discover, read, and then edit/write files to finish a task end-to-end",
};

/** Build the Zeus worker catalogue as brief lines, one per real profile. Throws
 * if a profile has no purpose hint (drift guard). */
export function workflowProfileCatalog(): string[] {
	return ZEUS_PROFILE_NAMES.map((name) => {
		const purpose = PROFILE_PURPOSE[name];
		if (!purpose) {
			throw new Error(`workflow: Zeus profile "${name}" has no purpose hint`);
		}
		const tools = ZEUS_PROFILES[name].tools.join(", ");
		return `- \`${name}\` (${tools}): ${purpose}`;
	});
}

/** Rules the Director must follow when decomposing the goal into a plan. */
export const WORKFLOW_PLANNING_RULES = [
	`Decompose the goal into an ORDERED pipeline of 2 to ${MAX_WORKFLOW_STAGES} stages. Each later stage may depend only on earlier stages: a pipeline, never a cycle.`,
	"Prefer fewer, well-scoped stages over many thin ones. If two steps share a goal and tools, merge them.",
	"A stage that gathers or inspects (read, search, test, lint, research) is a MAP stage: parallel Zeus workers. A stage that decides, merges, or judges is a REDUCE stage: you do it yourself.",
	"Pick the Zeus profile whose tools fit the stage's work. Never assign work a profile's tools cannot do (a reader cannot run tests; a searcher cannot run the build).",
	"If the goal is ambiguous, make the FIRST stage a scouting stage that resolves the ambiguity before you commit the rest of the plan.",
] as const;

/** Rules the Director must follow when executing the plan. */
export const WORKFLOW_EXECUTION_RULES = [
	`Run stages strictly in order. For a MAP stage, dispatch all of its workers in ONE Zeus call so they run in parallel; never exceed ${MAX_ZEUS_PER_DISPATCH} workers per call.`,
	"Give each worker a self-contained task string: restate the goal, the stage's objective, and the distilled output of prior stages it needs. A worker sees only what you hand it.",
	"Zeus workers cannot write files or call other workers. If the goal needs code changes, YOU make them between stages, never a worker.",
	"Treat a worker CONFIDENCE below 60 as a signal to investigate, not a result to trust.",
	"Never fabricate a stage result. If a stage returns nothing usable, say so and adapt the plan; do not invent output to keep the pipeline moving.",
	"Stop early if a stage proves the goal is already met or impossible. Report that instead of running the remaining stages.",
] as const;

/** System-prompt section for ultra effort mode. Tells the Director to treat the
 * user's prompt as the workflow goal and execute the same PLAN/EXECUTE/SYNTHESIZE
 * pipeline without an explicit /workflow invocation. */
export function buildWorkflowSystemSection(): string {
	return [
		"# Workflow Orchestration (ultra effort)",
		"",
		"Treat the user's request as the workflow goal. Execute in three phases:",
		"",
		"## Phase 1: PLAN",
		"Decompose the goal into an ordered pipeline of stages. Rules:",
		...WORKFLOW_PLANNING_RULES.map((r, i) => `${i + 1}. ${r}`),
		"",
		"Available Zeus worker profiles:",
		...workflowProfileCatalog(),
		"",
		"## Phase 2: EXECUTE",
		"Run the plan stage by stage. Rules:",
		...WORKFLOW_EXECUTION_RULES.map((r, i) => `${i + 1}. ${r}`),
		"",
		"## Phase 3: SYNTHESIZE",
		"Emit the final result as: WORKFLOW: <goal> / Plan: <stages> / Result: <deliverable> / Follow-ups: <next steps or none>",
	].join("\n");
}
