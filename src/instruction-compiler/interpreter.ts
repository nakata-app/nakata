// Instruction Compiler — the semantic interpreter (§5, §36, §50, §51).
//
// Hybrid: a deterministic pattern pass first (patterns.ts), then ONE structured
// model call only when the message is ambiguous (needsModel). The model returns
// a JSON SemanticDelta which is schema-validated; any failure degrades safely to
// the deterministic partial plus the raw instruction, so the CLI never becomes
// unusable because interpretation failed (§51, §52).
//
// The interpreter is provider-agnostic behind InstructionInterpreter (§50): the
// LLM seam takes a minimal `complete` function so OpenAI/Anthropic/local models
// or a test stub can be swapped without touching the compiler or reducer.

import type { SemanticDelta, IterationType, Persistence } from "./types.ts";
import { matchPatterns } from "./patterns.ts";

export interface InterpreterInput {
	rawUserInput: string;
	signal?: AbortSignal;
	/** Compact snapshot of the active task, so the model can resolve references
	 *  ("önceki", "onu") against real state rather than a summary (§4, §47). */
	taskDigest?: string;
	/** Recent attempt ids/approaches for coreference resolution (§47). */
	recentAttempts?: { attemptId: string; approach: string; result: string }[];
}

export interface InterpreterResult {
	delta: SemanticDelta;
	/** True when the deterministic fallback was used (model skipped or failed).
	 *  Surfaced in debug mode so a wrong reading can be diagnosed (§53). */
	usedFallback: boolean;
	source: "deterministic" | "model" | "fallback";
}

export interface InstructionInterpreter {
	interpret(input: InterpreterInput): Promise<InterpreterResult>;
}

/** Minimal LLM seam: a single non-streaming call returning raw text (§50). */
export type CompleteFn = (systemPrompt: string, userText: string, options?: { signal?: AbortSignal }) => Promise<string>;

/** Release preflight even if a provider fails to settle after cancellation. */
function withAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	return new Promise((resolve, reject) => {
		const abort = () => { cleanup(); reject(signal.reason); };
		const cleanup = () => signal.removeEventListener("abort", abort);
		signal.addEventListener("abort", abort, { once: true });
		work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
		if (signal.aborted) abort();
	});
}

const VALID_TYPES = new Set<IterationType>([
	"NEW_TASK", "CONTINUE", "REFINE", "CORRECT", "REVERT", "PARTIAL_REVERT",
	"RETRY", "ALTERNATIVE_APPROACH", "ADD_CONSTRAINT", "REMOVE_CONSTRAINT",
	"CHANGE_GOAL", "EXPAND_SCOPE", "REDUCE_SCOPE", "ASK_EXPLANATION", "VERIFY",
	"INSPECT_ONLY", "IMPLEMENT", "STOP", "UNKNOWN",
]);
const VALID_PERSIST = new Set<Persistence>(["temporary", "task", "session", "persistent"]);

/** Build a delta with safe defaults, then overlay a validated partial. */
export function emptyDelta(currentInstruction: string): SemanticDelta {
	return {
		iterationTypes: [],
		addConstraints: [],
		removeConstraints: [],
		addPreferences: [],
		addNonGoals: [],
		preserve: [],
		currentInstruction,
		references: [],
		uncertainties: [],
		confidence: 0,
	};
}

/** Merge a deterministic partial into a base delta (deterministic wins on the
 *  fields it is confident about; the model fills the rest). */
export function overlayPartial(base: SemanticDelta, partial: Partial<SemanticDelta>): SemanticDelta {
	const merged = { ...base };
	const union = <T>(left: T[], right: T[] = []): T[] => [...new Set([...left, ...right])];
	const unionEntries = <T extends { text: string }>(left: T[], right: T[] = []): T[] => {
		const entries = [...left];
		for (const item of right) {
			const index = entries.findIndex((e) => e.text.trim().toLowerCase() === item.text.trim().toLowerCase());
			if (index < 0) entries.push(item);
			else entries[index] = item; // explicit deterministic match wins over model reading
		}
		return entries;
	};
	merged.iterationTypes = union(base.iterationTypes, partial.iterationTypes);
	merged.addConstraints = unionEntries(base.addConstraints, partial.addConstraints);
	merged.addPreferences = unionEntries(base.addPreferences, partial.addPreferences);
	merged.removeConstraints = union(base.removeConstraints, partial.removeConstraints);
	merged.addNonGoals = union(base.addNonGoals, partial.addNonGoals);
	merged.preserve = union(base.preserve, partial.preserve);
	merged.uncertainties = union(base.uncertainties, partial.uncertainties);
	if (partial.scopeInScope?.length) merged.scopeInScope = union(base.scopeInScope ?? [], partial.scopeInScope);
	if (partial.scopeOutOfScope?.length) merged.scopeOutOfScope = union(base.scopeOutOfScope ?? [], partial.scopeOutOfScope);
	if (partial.revertTarget) merged.revertTarget = partial.revertTarget;
	if (partial.goalUpdate) merged.goalUpdate = partial.goalUpdate;
	return merged;
}

/** Validate arbitrary parsed JSON into a SemanticDelta, discarding junk fields
 *  (§36: do not trust free-form parser output). Returns null if unusable. */
export function validateDelta(parsed: unknown, rawInstruction: string): SemanticDelta | null {
	if (!parsed || typeof parsed !== "object") return null;
	const p = parsed as Record<string, unknown>;
	const out = emptyDelta(
		typeof p.current_instruction === "string" && p.current_instruction.trim()
			? p.current_instruction.trim()
			: rawInstruction,
	);
	const types = Array.isArray(p.iteration_types) ? p.iteration_types : [];
	out.iterationTypes = types.filter((t): t is IterationType => VALID_TYPES.has(t as IterationType));
	if (typeof p.goal_update === "string" && p.goal_update.trim()) out.goalUpdate = p.goal_update.trim();

	const asConstraints = (v: unknown) =>
		(Array.isArray(v) ? v : [])
			.map((c) => {
				const o = (c ?? {}) as Record<string, unknown>;
				const text = typeof o.text === "string" ? o.text.trim() : "";
				if (!text) return null;
				const persistence = VALID_PERSIST.has(o.persistence as Persistence)
					? (o.persistence as Persistence)
					: "task";
				const confidence = typeof o.confidence === "number" ? o.confidence : 0.7;
				return { text, persistence, confidence };
			})
			.filter((x): x is { text: string; persistence: Persistence; confidence: number } => x !== null);
	out.addConstraints = asConstraints(p.add_constraints);
	out.addPreferences = asConstraints(p.add_preferences);
	out.removeConstraints = (Array.isArray(p.remove_constraints) ? p.remove_constraints : [])
		.filter((s): s is string => typeof s === "string");
	out.preserve = (Array.isArray(p.preserve) ? p.preserve : []).filter((s): s is string => typeof s === "string");
	out.addNonGoals = (Array.isArray(p.add_non_goals) ? p.add_non_goals : []).filter((s): s is string => typeof s === "string");
	out.uncertainties = (Array.isArray(p.uncertainties) ? p.uncertainties : []).filter((s): s is string => typeof s === "string");
	if (Array.isArray(p.scope_out_of_scope))
		out.scopeOutOfScope = p.scope_out_of_scope.filter((s): s is string => typeof s === "string");
	if (Array.isArray(p.scope_in_scope))
		out.scopeInScope = p.scope_in_scope.filter((s): s is string => typeof s === "string");
	const rt = p.revert_target as Record<string, unknown> | undefined;
	if (rt && typeof rt === "object") {
		const resolvedId = typeof rt.resolved_id === "string" ? rt.resolved_id : undefined;
		out.revertTarget = {
			type: "previous_attempt",
			resolvedId,
			confidence: typeof rt.confidence === "number" ? rt.confidence : 0.5,
		};
	}
	out.confidence = typeof p.confidence === "number" ? Math.max(0, Math.min(1, p.confidence)) : 0.6;
	return out;
}

/** Extract the first balanced JSON object, ignoring prose placeholders and
 *  braces within quoted strings (including escaped quotes/backslashes). */
export function extractJson(text: string): unknown {
	const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
	const body = fence ? fence[1]! : text;
	const parseObject = (candidate: string): Record<string, unknown> | null => {
		try {
			const parsed: unknown = JSON.parse(candidate);
			return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
				? parsed as Record<string, unknown> : null;
		} catch {
			return null;
		}
	};
	const whole = parseObject(body.trim());
	if (whole) return whole;
	for (let start = 0; start < body.length; start++) {
		if (body[start] !== "{") continue;
		let depth = 0;
		let quoted = false;
		let escaped = false;
		for (let end = start; end < body.length; end++) {
			const c = body[end];
			if (quoted) {
				if (escaped) escaped = false;
				else if (c === "\\") escaped = true;
				else if (c === '"') quoted = false;
				continue;
			}
			if (c === '"') quoted = true;
			else if (c === "{") depth++;
			else if (c === "}" && --depth === 0) {
				const parsed = parseObject(body.slice(start, end + 1));
				if (parsed) return parsed;
				break;
			}
		}
	}
	return null;
}

const INTERPRETER_SYSTEM = `You convert a user's short natural-language coding message into a STRICT JSON
semantic delta describing how it changes an ongoing task. You do NOT solve the
task and you do NOT invent product requirements. Output ONLY JSON, no prose.

The user may write Turkish, English, mixed, informal, with typos. Preserve exact
semantics. Classify the message; extract only what the user LITERALLY meant.

JSON shape (omit fields that do not apply):
{
  "iteration_types": [one or more of: NEW_TASK, CONTINUE, REFINE, CORRECT, REVERT,
    PARTIAL_REVERT, RETRY, ALTERNATIVE_APPROACH, ADD_CONSTRAINT, REMOVE_CONSTRAINT,
    CHANGE_GOAL, EXPAND_SCOPE, REDUCE_SCOPE, ASK_EXPLANATION, VERIFY, INSPECT_ONLY,
    IMPLEMENT, STOP, UNKNOWN],
  "goal_update": "only if the user genuinely changed the primary goal, else omit",
  "add_constraints": [{"text": "...", "persistence": "task|persistent", "confidence": 0..1}],
  "remove_constraints": ["text of a constraint the user explicitly lifted"],
  "preserve": ["behavior the user just confirmed is correct and must not break"],
  "revert_target": {"resolved_id": "attempt id from context if resolvable", "confidence": 0..1},
  "scope_out_of_scope": ["things explicitly out of scope"],
  "current_instruction": "one compact imperative sentence of what to do THIS turn",
  "uncertainties": ["anything genuinely ambiguous"],
  "confidence": 0..1
}

Rules: newest explicit user instruction wins. Do not fabricate constraints not
stated. Prefer the smallest transformation. If a reference like "onu/önceki"
cannot be resolved from the given context, add an uncertainty rather than
guessing.`;

function buildUserBlock(input: InterpreterInput): string {
	const parts = [`USER MESSAGE:\n${input.rawUserInput}`];
	if (input.taskDigest) parts.push(`ACTIVE TASK:\n${input.taskDigest}`);
	if (input.recentAttempts?.length) {
		const lines = input.recentAttempts
			.map((a) => `- ${a.attemptId}: ${a.approach} (${a.result})`)
			.join("\n");
		parts.push(`RECENT ATTEMPTS:\n${lines}`);
	}
	return parts.join("\n\n");
}

/** The production interpreter. `complete` is optional: without it (or when it
 *  fails) the interpreter is purely deterministic, which is the safe fallback. */
export class HybridInterpreter implements InstructionInterpreter {
	constructor(private readonly complete?: CompleteFn) {}

	async interpret(input: InterpreterInput): Promise<InterpreterResult> {
		input.signal?.throwIfAborted();
		const raw = input.rawUserInput;
		const pat = matchPatterns(raw);
		const base = emptyDelta(raw);
		const deterministic = overlayPartial(base, pat.partial);
		deterministic.confidence = pat.confidence;

		// High-confidence deterministic reading with nothing left to resolve:
		// skip the model entirely (§35, §59).
		if (!pat.needsModel && pat.confidence >= 0.6) {
			return { delta: deterministic, usedFallback: false, source: "deterministic" };
		}
		// No model available: deterministic is the safe fallback (§51).
		if (!this.complete) {
			if (deterministic.iterationTypes.length === 0) deterministic.iterationTypes = ["IMPLEMENT"];
			return { delta: deterministic, usedFallback: true, source: "fallback" };
		}
		try {
			const text = await withAbort(this.complete(INTERPRETER_SYSTEM, buildUserBlock(input), { signal: input.signal }), input.signal);
			input.signal?.throwIfAborted();
			const parsed = extractJson(text);
			const validated = validateDelta(parsed, raw);
			if (!validated) {
				if (deterministic.iterationTypes.length === 0) deterministic.iterationTypes = ["IMPLEMENT"];
				return { delta: deterministic, usedFallback: true, source: "fallback" };
			}
			// Union the model reading with the deterministic literals: explicit
			// constraints the patterns caught must never be lost if the model omits
			// them (§37 — deterministic literals are high-trust).
			const unioned = overlayPartial(validated, pat.partial);
			return { delta: unioned, usedFallback: false, source: "model" };
		} catch {
			input.signal?.throwIfAborted();
			if (deterministic.iterationTypes.length === 0) deterministic.iterationTypes = ["IMPLEMENT"];
			return { delta: deterministic, usedFallback: true, source: "fallback" };
		}
	}
}
