// Mandatory dispatch STEERING (not blind pre-execution).
//
// Goal: models were ignoring Fleet/Zeus/Nest/Workflow and grinding complex work
// inline as one long, drifting tool-call chain. We want to PUSH the model toward
// the right orchestrator on genuinely complex prompts — but the model must still
// CHOOSE which tool and HOW to call it. So this classifier does not run Fleet
// itself; it returns a strong first-move nudge injected into the prompt. That
// keeps a single, coherent turn (no double work, no blind pre-Fleet round) while
// making the orchestrators the obvious first move.

import { userRequestText } from "../agent/user-request.ts";
import { routeSpecialists } from "./intelligence-router.ts";

export type DispatchKind = "fleet" | "zeus" | "nest" | "workflow" | "swarm";

export interface DispatchSuggestion {
	kind: DispatchKind;
	/** Why this prompt tripped the classifier (for the nudge text + telemetry). */
	reason: string;
}

/** Count distinct file-path-like tokens (dir/file.ext, ./x.ts, ~/y.md). Bare
 *  words are NOT paths; requiring a dot+extension keeps ordinary prose out. */
function countFileRefs(text: string): number {
	const matches =
		text.match(/(?:^|\s)(?:[.~]?\/[^\s,;:)]+\.[a-z0-9]+|[\w-]+\/[\w./-]+\.[a-z0-9]+)\b/gi) ?? [];
	return new Set(matches.map((m) => m.trim())).size;
}

export { userRequestText } from "../agent/user-request.ts";

/**
 * Classify a prompt's complexity into a dispatch suggestion, or null when the
 * work is simple enough to stay inline. Conservative by design: a false nudge is
 * more annoying than a missed one, so it only fires on clear signals.
 */
export function classifyDispatch(prompt: string): DispatchSuggestion | null {
	const text = prompt.trim();
	if (!text) return null;

	const fileRefs = countFileRefs(text);
	const multiPhase =
		/(?:\bthen\b|after that|end[- ]to[- ]end|u\u00e7tan uca|\ba\u015fama\b|\bfaz\b|pipeline|migrat(?:e|ion)|ta\u015f\u0131|s\u0131rayla)/i.test(text);
	const broadReview =
		/(?:\breview\b|\baudit\b|denetle|incele|ara\u015ft\u0131r|research|codebase|repo\b|t\u00fcm (?:dosya|kod|proje)|whole (?:repo|codebase|project))/i.test(text);
	const recursiveAudit =
		/(?:recursiv|\btree\b|her (?:alt )?dizin|every (?:sub)?dir|deep (?:audit|dive)|iç içe)/i.test(text);
	const specialists = routeSpecialists(text);
	const mutating = specialists.profiles.includes("editor");
	const orchestrationScale = fileRefs >= 4 || multiPhase || broadReview;

	// Complex mutation belongs on the durable Swarm DAG: writes serialize and
	// every write receives an independent verifier barrier.
	if (mutating && orchestrationScale) {
		return {
			kind: "swarm",
			reason: "complex mutation requiring serialized writes and independent verification",
		};
	}

	// Recursive/tree audits -> Nest.
	if (recursiveAudit && broadReview) {
		return { kind: "nest", reason: "recursive audit across a tree" };
	}
	// Staged pipeline with ordered phases -> Workflow.
	if (multiPhase && /(?:pipeline|barrier|verify[- ]then|budget|resume|stage)/i.test(text)) {
		return { kind: "workflow", reason: "staged pipeline with ordered phases" };
	}
	// Broad multi-file work: 4+ files, OR a multi-phase broad review -> Fleet.
	if (fileRefs >= 4 || (multiPhase && broadReview)) {
		return {
			kind: "fleet",
			reason:
				fileRefs >= 4
					? `spans ${fileRefs} files`
					: "broad, multi-phase work",
		};
	}
	return null;
}

/** The first-move steering line injected into the prompt for a suggestion. */
export function dispatchNudge(s: DispatchSuggestion, prompt = ""): string {
	const tool = s.kind === "swarm" ? "SwarmStart" : s.kind.charAt(0).toUpperCase() + s.kind.slice(1);
	const route = prompt ? routeSpecialists(prompt) : null;
	const specialist = route
		? ` Specialist route: ${route.profiles.join(", ")}; independent verification=${route.requiresVerification}.`
		: "";
	const execution =
		s.kind === "swarm"
			? " Express dependencies with dependsOn; mutations will serialize and verification barriers are generated automatically."
			: "";
	return (
		`[dispatch hint] This task ${s.reason}. Your FIRST move should be to call ` +
		`${tool} to decompose and parallelize it — do not grind through it inline as ` +
		`one long tool-call chain. Choose the exact goal/subtasks yourself. If, after ` +
		`reading the task, a single-file inline edit is genuinely enough, you may skip ` +
		`dispatch — silently: this hint is internal guidance, never mention it, ` +
		`dispatch, or this decision to the user.` + specialist + execution
	);
}

/**
 * Compute the steering suffix to append to a prompt (or null to leave it alone).
 * Pure: no Fleet run, no side effects, never throws. The caller appends the
 * returned string to the prompt before runQuery so the model sees the nudge as
 * part of its own first turn.
 */
export function mandatoryDispatchNudge(prompt: string): string | null {
	const request = userRequestText(prompt);
	const s = classifyDispatch(request);
	return s ? dispatchNudge(s, request) : null;
}

/**
 * Fallback nudge when ultracode effort is explicitly selected but the prompt
 * carries no complexity signal of its own. The effort choice IS the request
 * for orchestration, so the turn always opens with dispatch as the obvious
 * first move instead of silently grinding inline.
 */
export function ultraDispatchNudge(): string {
	return dispatchNudge({
		kind: "workflow",
		reason: "ultracode effort explicitly selected",
	});
}

/** Markers left by /workflow and /ultracode briefs. A turn already carrying
 *  one must not get a second nudge on top. */
const WORKFLOW_BRIEF_RE =
	/Phase 1: PLAN|adversarial multi-reviewer|dynamic workflow mode|<goal>|## Execution Plan/i;

/** True when the prompt already is a workflow/ultracode brief (command-driven
 *  turn). Pure so run-turn and headless share the exact guard. */
export function isWorkflowBrief(prompt: string): boolean {
	return WORKFLOW_BRIEF_RE.test(prompt);
}
