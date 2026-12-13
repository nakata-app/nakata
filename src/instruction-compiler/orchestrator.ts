// Instruction Compiler — orchestrator (§44).
//
// The single entry point the CLI calls. Ties interpret → reduce → persist →
// compile into one deterministic pipeline with a guaranteed safe fallback (§51):
// if ANYTHING throws, it returns the raw user input as the instruction and the
// prior state unchanged, so ordinary CLI usage never breaks. Opt-in: the CLI
// only invokes this when the feature flag/command is on (per product decision).

import type { CompleteFn } from "./interpreter.ts";
import { HybridInterpreter } from "./interpreter.ts";
import { reduce, reduceFirst } from "./reducer.ts";
import { compileInstruction } from "./compiler.ts";
import { extractRepositoryRules, gatherRepositoryFacts } from "./repository-context.ts";
import {
	createSessionMemoryProvider,
	newId,
	type AgentMemoryProvider,
	type RawUserMessage,
} from "./state.ts";
import { classifyTurnAuthority, isResumableTask } from "./turn-authority.ts";
import type { TaskState, SemanticDelta, UserTurnAuthority } from "./types.ts";

export interface ProcessOptions {
	signal?: AbortSignal;
	/** Maximum preflight latency before handing the original request through. */
	timeoutMs?: number;
	/** Conversation identity, preserved on resume and changed on /clear. */
	sessionId?: string;
	/** Optional LLM seam; without it the interpreter is purely deterministic. */
	complete?: CompleteFn;
	/** Swappable persistence (§34). Defaults to local JSON. */
	memory?: AgentMemoryProvider;
	/** Skip repo facts/rules gathering (e.g. non-repo or --raw-instruction). */
	skipRepoContext?: boolean;
}

export interface ProcessResult {
	/** The compact instruction to hand the coding agent. */
	compiledInstruction: string;
	/** Authoritative next task state (already persisted). */
	state: TaskState;
	/** Verbatim message stored for recovery (§1). */
	rawMessage: RawUserMessage;
	approxTokens: number;
	/** True when a fallback path produced the result (debug/observability §53). */
	usedFallback: boolean;
	source: "deterministic" | "model" | "fallback" | "error-fallback";
	/** What the reducer changed this turn (debug §30). */
	changes: string[];
	/** The interpreted delta, exposed for --explain-instruction developer mode. */
	delta: SemanticDelta;
	/** Execution authority resolved for THIS turn — the task-boundary gate.
	 *  NONE means no stale task leaked into the prompt and the
	 *  caller MUST NOT invoke the planner or autonomous tools off this turn. */
	authority: UserTurnAuthority;
	/** True when the compiled instruction is a plain conversational passthrough
	 *  (no TASK/EXECUTION block, no read-only context). Pure social/greeting/
	 *  cancel turns with no active task. */
	conversational: boolean;
	/** THE defense-in-depth gate for callers (planner/tool authority). True only
	 *  when this turn is TASK or CONTINUE. Conversational turns (questions/corrections
	 *  with read-only task context) are false: the model may answer using context
	 *  but the runtime must not treat this turn as authorizing new autonomous work. */
	authorizesWork: boolean;
}

/** Build a short digest of the active task for the interpreter to resolve
 *  references against (§4) — compact, not the whole state. */
function digest(state: TaskState | null): string | undefined {
	if (!state) return undefined;
	const parts: string[] = [`goal: ${state.goalPrimary}`];
	const cons = state.constraints.filter((c) => !c.supersededBy).map((c) => c.value);
	if (cons.length) parts.push(`constraints: ${cons.join("; ")}`);
	const prot = state.protectedBehavior.filter((p) => !p.supersededBy).map((p) => p.value);
	if (prot.length) parts.push(`protected: ${prot.join("; ")}`);
	return parts.join("\n");
}

/**
 * How long the interpreter's model call may hold up a turn before the raw
 * prompt goes through on its own (usedFallback). It sits in front of every
 * task turn, and a reasoning "flash" model behind a busy gateway routinely
 * needed the whole old 3s — the user felt it as a slow first token on every
 * message. SVELKA_COMPILE_TIMEOUT_MS overrides.
 */
export function preflightBudgetMs(env: Record<string, string | undefined> = process.env): number {
	const v = Number(env.SVELKA_COMPILE_TIMEOUT_MS);
	return Number.isFinite(v) && v > 0 ? v : 1_200;
}

/**
 * Process one natural-language user message end to end.
 * Interpretation failures fall back to raw input; explicit cancellation propagates.
 */
export async function processUserMessage(
	cwd: string,
	rawUserInput: string,
	opts: ProcessOptions = {},
): Promise<ProcessResult> {
	opts.signal?.throwIfAborted();
	const memory = opts.memory ?? createSessionMemoryProvider(opts.sessionId);
	const prev = memory.getActiveTask(cwd);
	const rawMessage: RawUserMessage = {
		messageId: newId("msg"),
		taskId: prev?.taskId ?? "pending",
		text: rawUserInput,
		createdAt: new Date().toISOString(),
	};

	// TASK-BOUNDARY GATE (§ user-turn authority). Resolve authority FIRST, from
	// the CURRENT turn + lifecycle state — never from "a plan exists". This is the
	// structural fix: a casual turn can no longer drag stale task state into the
	// prompt, and the caller learns whether the planner/tools are authorized.
	const resumable = isResumableTask(prev);
	const authority = classifyTurnAuthority(rawUserInput, {
		hasResumableTask: resumable,
		hasActiveTask: prev?.status === "active" || prev?.status === "blocked",
	});
	if (prev) authority.authorizedTaskId = prev.taskId;
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(new DOMException("Instruction preflight timed out", "TimeoutError")), opts.timeoutMs ?? preflightBudgetMs());
	const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;

	try {
		// CANCEL: the user revoked the active task. Abandon it so it can never
		// silently resume, and answer conversationally.
		if (authority.kind === "CANCEL" && prev && resumable) {
			const cancelled = memory.saveTaskState(cwd, {
				...prev,
				status: "abandoned",
				version: prev.version + 1,
				previousVersion: prev.version,
			});
			memory.appendRawMessage(cwd, rawMessage);
			return conversationalResult(rawUserInput, cancelled, rawMessage, authority, [
				`task ${prev.taskId} abandoned by user cancel`,
			]);
		}

		// NONE: conversational turn. Never authorizes autonomous work.
		if (authority.authority === "NONE") {
			// CORRECTION on an active task: fold the constraint into the ACTIVE task
			// (via the deterministic reducer) instead of starting new work, then
			// answer conversationally. The task keeps running; we only tightened it.
			if (authority.kind === "CORRECTION" && prev && resumable) {
				const interp = new HybridInterpreter(opts.complete);
				const { delta } = await interp.interpret({ rawUserInput, taskDigest: digest(prev), signal });
				signal.throwIfAborted();
				const reduced = reduce(prev, delta, rawMessage.messageId);
				rawMessage.taskId = reduced.state.taskId;
				memory.appendRawMessage(cwd, rawMessage);
				const state = memory.saveTaskState(cwd, reduced.state);
				return conversationalResult(rawUserInput, state, rawMessage, authority, reduced.changes);
			}
			memory.appendRawMessage(cwd, rawMessage);
			const carried = prev ?? reduceFirst(emptyImplementDelta(rawUserInput), rawMessage.messageId).state;
			return conversationalResult(rawUserInput, carried, rawMessage, authority, []);
		}

		// TASK / CONTINUE: work is authorized. Run the full interpret → reduce →
		// compile pipeline. CONTINUE resumes the prior task; TASK may start a new one.
		if (authority.kind === "CONTINUE" && prev) {
			authority.resumedTaskId = prev.taskId;
		}
		const interpreter = new HybridInterpreter(opts.complete);
		const recentAttempts = prev?.attempts.slice(-4).map((a) => ({
			attemptId: a.attemptId,
			approach: a.approach,
			result: a.result,
		}));
		const { delta, usedFallback, source } = await interpreter.interpret({
			rawUserInput,
			signal,
			taskDigest: authority.kind === "CONTINUE" ? digest(prev) : digest(prev),
			recentAttempts,
		});
		// CONTINUE is a turn-authority fact, not an interpreter reading: the
		// deterministic patterns never emit it and the model is not consulted on a
		// bare "devam". Tag the delta so the compiler renders the resumed goal in
		// the TASK header instead of the raw continuation phrase.
		if (authority.kind === "CONTINUE" && !delta.iterationTypes.includes("CONTINUE")) {
			delta.iterationTypes = [...delta.iterationTypes, "CONTINUE"];
		}

		const reduced = prev
			? reduce(prev, delta, rawMessage.messageId)
			: reduceFirst(delta, rawMessage.messageId);
		rawMessage.taskId = reduced.state.taskId;
		const repositoryRules = opts.skipRepoContext ? [] : extractRepositoryRules(cwd);
		const repositoryFacts = opts.skipRepoContext ? [] : await gatherRepositoryFacts(cwd, { signal });
		signal.throwIfAborted();
		const state = reduced.state;
		const compiled = compileInstruction({
			rawUserInput,
			taskState: state,
			delta,
			repositoryRules,
			repositoryFacts,
		});
		memory.appendRawMessage(cwd, rawMessage);
		const saved = memory.saveTaskState(cwd, state);
		if (!authority.authorizedTaskId) authority.authorizedTaskId = saved.taskId;

		return {
			compiledInstruction: compiled.text,
			state: saved,
			rawMessage,
			approxTokens: compiled.approxTokens,
			usedFallback,
			source,
			changes: reduced.changes,
			delta,
			authority,
			conversational: false,
			authorizesWork: true,
		};
	} catch {
		opts.signal?.throwIfAborted();
		// Total safety net (§51): hand back the raw input untouched so the coding
		// agent still receives the user's actual words and the CLI stays usable.
		// Even here we honour the authority gate: a conversational turn must not
		// fall back into an IMPLEMENT/EXECUTION passthrough of stale state.
		if (!deadline.signal.aborted) memory.appendRawMessage(cwd, rawMessage);
		const conversational = authority.authority === "NONE";
		return {
			compiledInstruction: rawUserInput,
			state: prev ?? reduceFirst(emptyImplementDelta(rawUserInput), rawMessage.messageId).state,
			rawMessage,
			approxTokens: Math.ceil(rawUserInput.length / 4),
			usedFallback: true,
			source: "error-fallback",
			changes: [],
			delta: emptyImplementDelta(rawUserInput),
			authority,
			conversational,
			// Even the error fallback must not authorize work on a conversational turn.
			authorizesWork: !conversational,
		};
	} finally {
		clearTimeout(timer);
	}
}

/** A neutral IMPLEMENT delta used only as a structural placeholder (fallbacks /
 *  carrying a prior state). It is never fed to the model on a conversational
 *  turn — those return before the interpreter runs. */
function emptyImplementDelta(rawUserInput: string): SemanticDelta {
	return {
		iterationTypes: ["IMPLEMENT"],
		addConstraints: [], removeConstraints: [], addPreferences: [],
		addNonGoals: [], preserve: [], currentInstruction: rawUserInput,
		references: [], uncertainties: [], confidence: 0,
	};
}

/** Build a conversational ProcessResult: the compiled instruction is the raw
 *  user text ONLY — no TASK header, no stale goal, no EXECUTION block — so the
 *  model answers the actual message and nothing authorizes autonomous work. */
function conversationalResult(
	rawUserInput: string,
	state: TaskState,
	rawMessage: RawUserMessage,
	authority: UserTurnAuthority,
	changes: string[],
): ProcessResult {
	return {
		compiledInstruction: rawUserInput.trim(),
		state,
		rawMessage,
		approxTokens: Math.ceil(rawUserInput.length / 4),
		usedFallback: false,
		source: "deterministic",
		changes,
		delta: emptyImplementDelta(rawUserInput),
		authority,
		conversational: true,
		authorizesWork: false,
	};
}
