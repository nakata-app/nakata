// Instruction Compiler — deterministic state reducer / merger (§37, §63, §64).
//
// After the interpreter emits a SemanticDelta, THIS code (not the model) applies
// it to the authoritative TaskState. Determinism here is what prevents accidental
// constraint loss: the model never regenerates the whole state, it only proposes
// changes, and the reducer merges them under fixed precedence + persistence rules
// (§7 newest explicit user instruction wins; §64 supersede, never delete).

import type { SemanticDelta, TaskState, Tagged, IterationType } from "./types.ts";
import { newId, newTaskState } from "./state.ts";

function tag(
	value: string,
	version: number,
	persistence: Tagged["persistence"],
	confidence: number,
	sourceMessageId?: string,
): Tagged {
	return {
		id: newId("c"),
		value,
		source: "user",
		sourceMessageId,
		createdAt: new Date().toISOString(),
		sinceVersion: version,
		confidence,
		persistence,
	};
}

function sameText(a: string, b: string): boolean {
	return a.trim().toLowerCase().replace(/\s+/g, " ") === b.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Match explicit overrides to the *same* protected concept, never an unrelated
 * constraint (e.g. permission to add zod must not lift a UI restriction). */
function normalized(value: string): string {
	return value.toLocaleLowerCase("tr").replace(/ı/g, "i").normalize("NFKD").replace(/\p{M}/gu, "");
}

const CONSTRAINT_FAMILIES: { mention: RegExp; restriction: RegExp }[] = [
	{ mention: /depend|paket|kutuphane|zod|library|package/, restriction: /depend/ },
	{ mention: /\bui\b|arayuz|interface|button|buton|stil|css/, restriction: /\bui\b/ },
	{ mention: /\bapi\b|endpoint|backward compat/, restriction: /\bapi\b|backward compatibility/ },
	{ mention: /schema|sema|tablo|database|veritabani/, restriction: /schema/ },
	{ mention: /migration/, restriction: /migration/ },
	{ mention: /\bcommit\b/, restriction: /\bcommit\b/ },
	{ mention: /\bpush\b/, restriction: /\bpush\b/ },
	{ mention: /generated/, restriction: /generated/ },
];

function restrictionTarget(value: string): string | null {
	const target = /^do not modify (?:the )?(.+)$/i.exec(value)?.[1];
	if (!target || /^(?:ui|api|database schema|generated files|new dependencies)$/i.test(target)) return null;
	return target;
}

function mentionsExactTarget(message: string, target: string): boolean {
	const escaped = normalized(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(^|[^a-z0-9_./-])${escaped}(?=$|[^a-z0-9_./-])`).test(normalized(message));
}

/** True when a delta signals a genuinely new, unrelated task (§32). A goal
 *  update alone is a CHANGE_GOAL (keeps constraints); NEW_TASK resets task-scoped
 *  state but never touches persistent/session preferences (handled by caller). */
export function isNewTask(delta: SemanticDelta): boolean {
	return delta.iterationTypes.includes("NEW_TASK");
}

export interface ReduceResult {
	state: TaskState;
	/** Human-readable list of what changed, for debug/provenance (§38). */
	changes: string[];
}

/**
 * Apply a semantic delta to a task state, producing the next version.
 * `messageId` links new entries to the raw user message that caused them (§21).
 */
export function reduce(
	prev: TaskState,
	delta: SemanticDelta,
	messageId: string,
): ReduceResult {
	// A brand-new task starts fresh but preserves nothing task-scoped from the
	// old one (§32). Persistent/session preferences live outside task state and
	// are re-applied by the memory layer, not here.
	let base: TaskState;
	if (isNewTask(delta) && prev.goalPrimary) {
		base = newTaskState(delta.goalUpdate || delta.currentInstruction);
	} else {
		base = { ...prev, previousVersion: prev.version, version: prev.version + 1 };
	}
	const v = base.version;
	const changes: string[] = [];

	// Goal update (§3): only a real CHANGE_GOAL replaces the primary goal; a plain
	// refinement/alternative keeps it.
	if (!isNewTask(delta) && delta.goalUpdate && delta.iterationTypes.includes("CHANGE_GOAL")) {
		if (!sameText(base.goalPrimary, delta.goalUpdate)) {
			changes.push(`goal: "${base.goalPrimary}" -> "${delta.goalUpdate}"`);
			base.goalPrimary = delta.goalUpdate;
		}
	} else if (!base.goalPrimary && delta.currentInstruction) {
		base.goalPrimary = delta.currentInstruction;
		changes.push(`goal set: "${base.goalPrimary}"`);
	}

	// Add constraints and preferences without losing their provenance.
	const constraints = base.constraints.map((c) => ({ ...c }));
	const preferences = [...base.preferences];
	for (const c of delta.addConstraints) {
		if (constraints.some((existing) => existing.supersededBy == null && sameText(existing.value, c.text))) continue;
		constraints.push(tag(c.text, v, c.persistence, c.confidence, messageId));
		changes.push(`+constraint: ${c.text} (${c.persistence})`);
	}
	for (const pref of delta.addPreferences) {
		if (!preferences.some((existing) => existing.supersededBy == null && sameText(existing.value, pref.text))) {
			preferences.push(tag(pref.text, v, pref.persistence, pref.confidence, messageId));
		}
		if (constraints.some((existing) => existing.supersededBy == null && sameText(existing.value, pref.text))) continue;
		constraints.push(tag(pref.text, v, pref.persistence, pref.confidence, messageId));
		changes.push(`+preference: ${pref.text}`);
	}
	base.preferences = preferences;

	const scope = base.scope
		? { inScope: [...base.scope.inScope], outOfScope: [...base.scope.outOfScope] }
		: { inScope: [] as string[], outOfScope: [] as string[] };
	const supersede = (entry: Tagged) => {
		entry.supersededBy = messageId;
		changes.push(`-constraint (overridden): ${entry.value}`);
		const target = restrictionTarget(entry.value);
		if (target) scope.outOfScope = scope.outOfScope.filter((x) => !sameText(x, target));
	};
	for (const removal of delta.removeConstraints) {
		const rl = normalized(removal);
		for (const existing of constraints) {
			if (existing.supersededBy != null) continue;
			const exact = rl.includes(normalized(existing.value));
			const target = restrictionTarget(existing.value);
			// A protected file named src/schema.ts is not the schema family:
			// explicit file/module restrictions require that exact target.
			const family = !target && CONSTRAINT_FAMILIES.some(({ mention, restriction }) =>
				mention.test(rl) && restriction.test(normalized(existing.value)));
			if (exact || family || (target && mentionsExactTarget(removal, target))) supersede(existing);
		}
	}
	base.constraints = constraints;

	// Preserve → protected behavior (§14). Confirmed-correct behavior must not be
	// broken by future iterations.
	const protectedBehavior = [...base.protectedBehavior];
	for (const p of delta.preserve) {
		if (protectedBehavior.some((x) => x.supersededBy == null && sameText(x.value, p))) continue;
		protectedBehavior.push(tag(p, v, "task", 1, messageId));
		changes.push(`protect: ${p}`);
	}
	base.protectedBehavior = protectedBehavior;

	// Non-goals + scope (§25).
	for (const ng of delta.addNonGoals) {
		if (base.explicitNonGoals.some((x) => sameText(x.value, ng))) continue;
		base.explicitNonGoals.push(tag(ng, v, "task", 0.9, messageId));
		changes.push(`non-goal: ${ng}`);
	}
	// Later explicit scope grants revoke the matching out-of-scope protection;
	// later exclusions win when both are supplied within the same delta.
	for (const target of delta.scopeInScope ?? []) {
		scope.outOfScope = scope.outOfScope.filter((item) => !sameText(item, target));
		if (!scope.inScope.some((item) => sameText(item, target))) scope.inScope.push(target);
		for (const existing of constraints) {
			if (existing.supersededBy != null) continue;
			const match = /^do not modify (?:the )?(.+)$/i.exec(existing.value);
			if (match && sameText(match[1]!, target)) supersede(existing);
		}
	}
	for (const target of delta.scopeOutOfScope ?? []) {
		scope.inScope = scope.inScope.filter((item) => !sameText(item, target));
		if (!scope.outOfScope.some((item) => sameText(item, target))) scope.outOfScope.push(target);
	}
	if (base.scope || scope.inScope.length || scope.outOfScope.length) base.scope = scope;

	// Uncertainties are informational; overwrite with the latest reading.
	if (delta.uncertainties.length) {
		base.uncertainties = delta.uncertainties.map((u) => tag(u, v, "temporary", 0.5, messageId));
	}

	// Status transitions from explicit signals (§18). STOP pauses; a VERIFY-only
	// message does not change status; success is set by execution tracking, not here.
	if (delta.iterationTypes.includes("STOP")) base.status = "awaiting_user";

	return { state: base, changes };
}

/** Convenience for the very first message of a task. */
export function reduceFirst(delta: SemanticDelta, messageId: string): ReduceResult {
	const fresh = newTaskState();
	return reduce(fresh, { ...delta, iterationTypes: ensureImplement(delta.iterationTypes) }, messageId);
}

function ensureImplement(types: IterationType[]): IterationType[] {
	if (types.length === 0) return ["IMPLEMENT"];
	return types;
}
