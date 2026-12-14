// Instruction Compiler — state → compact coding-agent instruction (§19, §45).
//
// Deterministic and local: given the authoritative TaskState plus the current
// raw message, it emits ONE compact instruction block. It optimizes for intent
// fidelity + constraint retention + low token overhead, NOT for prompt length
// (§45). It never invents product requirements (§8) and never dictates an
// implementation the repo has not been inspected for (§10); it prescribes what
// must remain TRUE and the inspect→reason→edit→verify lifecycle (§27).
//
// The compiled prompt is ephemeral (§42): it can always be regenerated from
// state, so it is never persisted as authoritative memory.

import type { SemanticDelta, TaskState, Tagged } from "./types.ts";

function activeValues(items: Tagged[]): string[] {
	return items.filter((i) => i.supersededBy == null).map((i) =>
		i.source === "inference" || (i.epistemics && i.epistemics !== "fact")
			? `[${i.epistemics ?? i.source}] ${i.value}` : i.value);
}

/** Keep technical identifiers while also matching their camel/Pascal/snake
 *  components. Unicode normalization makes Turkish queries match code symbols. */
const FAILURE_STOPWORDS = new Set([
	"a", "an", "and", "are", "around", "another", "the", "this", "that", "then",
	"to", "for", "from", "with", "in", "on", "of", "or", "is", "it", "use",
	"please", "try", "way", "fix", "add", "change", "continue", "different",
	"ve", "bir", "bu", "su", "ile", "icin", "gibi", "ama", "da", "de",
	"et", "devam", "olmadi", "baska", "sekilde", "coz", "duzelt", "dene",
]);

function failureTokens(value: string): Set<string> {
	const ascii = value.normalize("NFKD").replace(/ı/g, "i").replace(/\p{M}/gu, "");
	const camel = ascii.replace(/([a-z\d])([A-Z])/g, "$1 $2");
	const acronym = camel.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
	const pieces = [ascii, camel, acronym].flatMap((text) => text.match(/[\p{L}\p{N}]+/gu) ?? []);
	return new Set(pieces.map((word) => word.toLowerCase())
		.filter((word) => word.length >= 3 && !FAILURE_STOPWORDS.has(word)));
}

/** Rank active failed approaches by current-turn evidence (2x), backed by
 *  the active goal/scope (1x). Short retry/continuation turns fall back to the
 *  newest active failures rather than silently erasing RELEVANT HISTORY. */
function relevantFailures(state: TaskState, current: string, delta?: SemanticDelta): string[] {
	const weights = new Map<string, number>();
	for (const [value, weight] of [
		[current, 2],
		[state.goalPrimary, 1],
		...(state.scope?.inScope ?? []).map((scope): [string, number] => [scope, 1]),
	] as [string, number][]) {
		for (const token of failureTokens(value)) weights.set(token, Math.max(weight, weights.get(token) ?? 0));
	}
	const active = state.failedApproaches.filter((f) => f.supersededBy == null);
	const scored = active.map((f, index) => {
		const overlap = [...failureTokens(f.value)].reduce((score, token) => score + (weights.get(token) ?? 0), 0);
		return { text: f.value, overlap, index };
	}).filter((f) => f.overlap > 0).sort((a, b) => b.overlap - a.overlap || b.index - a.index);
	const selected = scored.slice(0, 3).map((f) => f.text);
	const isFollowUp = delta?.iterationTypes.some((type) =>
		["ALTERNATIVE_APPROACH", "RETRY", "CONTINUE", "CORRECT", "REFINE"].includes(type)) ?? false;
	if (isFollowUp || scored.length === 0) {
		for (const failure of [...active].reverse()) {
			if (selected.length >= 3) break;
			if (!selected.includes(failure.value)) selected.push(failure.value);
		}
	}
	return selected;
}

function verificationLine(state: TaskState): string | null {
	const v = state.verification;
	const parts: string[] = [];
	if (v.build && v.build !== "not_run") parts.push(`build ${v.build}`);
	if (v.unitTests && v.unitTests !== "not_run") parts.push(`unit tests ${v.unitTests}`);
	if (v.lint && v.lint !== "not_run") parts.push(`lint ${v.lint}`);
	if (v.manualReproduction === "not_verified" && parts.length)
		parts.push("runtime behavior NOT yet verified");
	return parts.length ? parts.join(", ") : null;
}

export interface CompileInput {
	rawUserInput: string;
	taskState: TaskState;
	delta: SemanticDelta;
	/** Relevant repo facts already gathered (§9); the compiler references, it
	 *  does not fabricate them (§10). */
	repositoryFacts?: string[];
	/** Repo-enforced rules (AGENTS.md etc.) that must survive iteration (§57). */
	repositoryRules?: string[];
}

export interface CompiledInstruction {
	text: string;
	/** Rough token estimate for the prompt-overhead metric (§54). */
	approxTokens: number;
}

/**
 * Produce the compact execution instruction. Section order follows §19: task,
 * current request, persistent constraints, relevant history, preserve, scope,
 * execution lifecycle. Empty sections are omitted (no ceremony, §28).
 */
export function compileInstruction(input: CompileInput): CompiledInstruction {
	const { rawUserInput, taskState: s, delta } = input;
	const lines: string[] = [];

	lines.push("TASK");
	// CONTINUE resumes the prior goal, so the header shows that goal. A fresh TASK
	// shows THIS turn's request: goalPrimary is only replaced on an explicit
	// CHANGE_GOAL/NEW_TASK, so for a new unrelated request it would be stale while
	// the real words sit in CURRENT USER REQUEST.
	const isContinue = delta.iterationTypes.includes("CONTINUE");
	lines.push(isContinue ? (s.goalPrimary || rawUserInput) : rawUserInput);
	lines.push("");

	// The current raw message always has maximum visibility (§65): show it
	// verbatim, not only its interpretation.
	lines.push("CURRENT USER REQUEST");
	lines.push(rawUserInput.trim());
	const instr = delta.currentInstruction.trim();
	if (instr && !instr.includes(rawUserInput.trim())) lines.push(`(interpreted intent, subordinate to the original request: ${instr})`);
	lines.push("");

	const constraints = activeValues(s.constraints);
	const repoRules = input.repositoryRules ?? [];
	if (constraints.length || repoRules.length) {
		lines.push("PERSISTENT CONSTRAINTS");
		for (const c of constraints) lines.push(`- ${c}`);
		for (const r of repoRules) lines.push(`- (repo) ${r}`);
		lines.push("");
	}

	for (const [title, items] of [
		["SUCCESS CONDITIONS", s.acceptanceCriteria],
		["EXPLICIT NON-GOALS", s.explicitNonGoals],
		["ASSUMPTIONS (verify before relying on them)", s.assumptions],
		["OPEN QUESTIONS", s.uncertainties],
	] as const) {
		const values = activeValues(items);
		if (!values.length) continue;
		lines.push(title, ...values.map(value => `- ${value}`), "");
	}
	lines.push("INTERPRETATION SAFETY");
	lines.push("- Inferences, assumptions, and unknowns are not user authorization. The original request takes precedence.");
	lines.push("- If an unresolved question changes the intended result or scope, ask one short, plain-language question; continue independent work.");
	lines.push("");

	const conflicts = s.conflicts.filter((c) => c.resolvedBy !== "user_override");
	if (conflicts.length) {
		lines.push("CONFLICTS (resolve explicitly, do not silently drop one)");
		for (const c of conflicts) lines.push(`- ${c.description}`);
		lines.push("");
	}

	const failures = relevantFailures(s, delta.currentInstruction || rawUserInput, delta);
	if (failures.length) {
		lines.push("RELEVANT HISTORY");
		for (const f of failures) lines.push(`- ${f}`);
		lines.push("- Do not repeat these unless new evidence justifies it.");
		lines.push("");
	}

	const preserve = activeValues(s.protectedBehavior);
	if (preserve.length) {
		lines.push("PRESERVE (respect provenance; verify inferred behavior)");
		for (const p of preserve) lines.push(`- ${p}`);
		lines.push("");
	}

	if (s.scope && (s.scope.inScope.length || s.scope.outOfScope.length)) {
		lines.push("SCOPE");
		if (s.scope.inScope.length) lines.push(`- In scope: ${s.scope.inScope.join(", ")}`);
		if (s.scope.outOfScope.length) lines.push(`- Out of scope: ${s.scope.outOfScope.join(", ")}`);
		lines.push("");
	}

	const facts = input.repositoryFacts ?? [];
	if (facts.length) {
		lines.push("REPOSITORY FACTS");
		for (const f of facts) lines.push(`- ${f}`);
		lines.push("");
	}

	const vLine = verificationLine(s);
	if (vLine) {
		lines.push("VERIFICATION STATE");
		lines.push(`- ${vLine}`);
		lines.push("");
	}

	// Revert intent gets an explicit safety instruction (§15, §16): target only
	// the relevant change, never a blind reset of unrelated work.
	if (delta.revertTarget) {
		lines.push("REVERT");
		const id = delta.revertTarget.resolvedId;
		lines.push(
			id
				? `- Undo only the changes from ${id}. Do not reset unrelated working-tree edits.`
				: "- Undo only the last agent-owned change relevant to the request. Do not reset unrelated working-tree edits.",
		);
		lines.push("");
	}

	lines.push("EXECUTION");
	lines.push("- Inspect the relevant code/state before editing; confirm the root cause.");
	lines.push("- Follow existing architecture and conventions; make the smallest correct change.");
	if (constraints.length) lines.push("- Keep confirmed persistent constraints above true; do not elevate inferred constraints into requirements.");
	lines.push("- Run relevant verification, then report changed files and what was and was not verified.");

	const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return { text, approxTokens: Math.ceil(text.length / 4) };
}
