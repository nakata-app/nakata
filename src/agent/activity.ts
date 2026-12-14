// Deterministic activity-stream helpers (the factual spine + narration guards).
// Pure and side-effect-free so they unit-test in isolation. The runtime
// (runQuery) feeds it tool events and text chunks; consumers map the result to
// rows. Everything here is DERIVED from observable events, never from model
// claims or prose, so the narrated stream stays honest.

import type { ActivityPhase } from "../types/core.ts";

/** Protective heuristic, NOT an architectural contract: the max length of
 *  model public text held as a narration candidate before a tool call. Under
 *  the cap the text becomes an activity narration row at the tool boundary;
 *  over it (or a whole long paragraph arriving in one chunk) it is treated as
 *  answer/paragraph text and rendered normally. */
export const ACTIVITY_NARRATION_MAX_CHARS = 320;

/** Whether a text tail reads as a finished sentence. Shared by the narration
 *  flush (query.ts: a mid-sentence narration must not become an activity row)
 *  and the TUI2 reducer's tool-card placement, so both agree on the contract. */
export function sentenceIsComplete(text: string): boolean {
	const tail = text.trimEnd();
	if (!tail) return false;
	if (tail.endsWith("```")) return true;
	return /[.!?…:;](?:["'’”»)\]}*_~`]+)?$/u.test(tail);
}

const IMPLEMENT_TOOLS = new Set([
	"Write",
	"Edit",
	"MultiEdit",
	"NotebookEdit",
]);
const VERIFY_TOOLS = new Set(["Test", "Typecheck", "Verify", "Build", "Lint"]);
const INVESTIGATE_TOOLS = new Set([
	"Read",
	"LS",
	"List",
	"Grep",
	"Glob",
	"Search",
	"Inspect",
	"WebSearch",
	"WebFetch",
]);
const INVESTIGATE_BASH =
	/\b(git|ls|cat|stat|pwd|which|find|grep|rg|head|tail|wc|tree)\b/;
const VERIFY_BASH = /\b(test|typecheck|tsc|build|verify|lint|check|spec|coverage)\b/;

/** Map a tool call to the factual activity phase its work belongs to.
 *  `preview` is the salient argument (used to classify Bash commands).
 *  Returns undefined for unclassifiable tools so the caller keeps the prior
 *  phase instead of guessing a semantic conclusion. */
export function activityPhaseForTool(
	name: string | undefined,
	preview?: string,
): ActivityPhase | undefined {
	const n = name ?? "";
	if (IMPLEMENT_TOOLS.has(n)) return "implementing";
	if (VERIFY_TOOLS.has(n)) return "verifying";
	if (INVESTIGATE_TOOLS.has(n)) return "investigating";
	if (n === "Bash") {
		const p = preview ?? "";
		if (VERIFY_BASH.test(p)) return "verifying";
		if (INVESTIGATE_BASH.test(p)) return "investigating";
		// An unclassified command is work in progress; "implementing" is the
		// least-wrong factual category (never a semantic claim).
		return "implementing";
	}
	return undefined;
}

/** Visual weight of a narration message: short interjections read as quiet
 *  asides, full sentences/substantial fragments as major beats. */
export function activityImportance(message: string): "major" | "quiet" {
	return message.trim().length < 24 ? "quiet" : "major";
}

/** The SINGLE, stable verb for the investigation phase.
 *
 *  Previously this rotated through ten synonyms (Reading/Scanning/Surveying/
 *  Probing/…) every 2 minutes. In practice that read as INCONSISTENT: the same
 *  ongoing work was labelled "Surveying" then "Scanning" then "Checked" within
 *  one task, so the user could not tell whether the tool/activity had actually
 *  changed. A stable pair — present `Inspecting`, past `Inspected` — keeps the
 *  live bar and the settled timeline reading as one steady activity. The `now`
 *  parameter is retained for signature compatibility but no longer varies the
 *  result. */
export function inspectVerb(_now = Date.now()): string {
	return "Inspecting";
}

/** Past-tense investigation verb (completed form of `inspectVerb`). */
export function inspectVerbPast(_now = Date.now()): string {
	return "Inspected";
}

/** Display verb for a phase (shared by the live bar and narration headers so
 *  live and completed activity read as one design system). */
export function activityPhaseVerb(phase: ActivityPhase): string {
	switch (phase) {
		case "investigating":
			return inspectVerb();
		case "implementing":
			return "Implementing";
		case "verifying":
			return "Verifying";
		case "recovering":
			return "Recovering";
		case "finalizing":
			return "Finalizing";
	}
}