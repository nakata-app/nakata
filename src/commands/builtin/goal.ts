
import type { LocalCommand } from "../types.ts";

// /goal: session-scoped stop condition, ported from a reference /goal design.
// The TUI owns the live state (only it can re-submit prompts): after each turn
// an LLM judge checks the condition against the conversation; unmet -> the TUI
// re-fires a continuation prompt, met -> the goal announces success and clears
// itself. This module holds the pure, testable pieces; the TUI wires them.

/** Same cap the reference design applies to a goal condition. */
export const GOAL_MAX_LEN = 4000;

/** Words that clear the active goal (parity with the reference /goal). */
const GOAL_CLEAR_WORDS = new Set([
	"clear",
	"stop",
	"off",
	"reset",
	"none",
	"cancel",
]);

export function isGoalClearWord(token: string): boolean {
	return GOAL_CLEAR_WORDS.has(token.toLowerCase());
}

/** Live goal state kept by the TUI (mirrors the reference activeGoal). */
export interface ActiveGoal {
	condition: string;
	iterations: number;
	setAt: number;
	lastReason?: string;
	/** Consecutive judge failures; the TUI clears the goal after too many. */
	judgeErrors: number;
}

/**
 * The meta prompt sent to the model when a goal is set (port of the reference
 * "Stop hook is now active" directive, adapted: svelka's check runs as a
 * turn-end judge, not a Stop hook).
 */
export function buildGoalKickoffPrompt(condition: string): string {
	return (
		`A session goal is now active with condition: "${condition}". ` +
		"Briefly acknowledge the goal, then immediately start (or continue) working toward it. " +
		"Treat the condition itself as your directive and do not pause to ask the user what to do. " +
		"After each turn an automatic check verifies the condition and will push you to continue until it holds. " +
		"The goal auto-clears once the condition is met; do not tell the user to run `/goal clear` after success, that is only for clearing a goal early."
	);
}

/**
 * The continuation prompt re-fired when the judge says the condition is not
 * met yet (the equivalent of the reference blocking Stop-hook error).
 */
export function buildGoalContinuePrompt(
	condition: string,
	reason: string,
): string {
	return (
		`[goal check] The stop condition is NOT met yet: ${reason}\n` +
		`Keep working toward the goal: "${condition}". ` +
		"Do the next concrete step now; do not stop or ask for confirmation until the condition holds."
	);
}

/**
 * The judge message appended to a forked copy of the conversation. Mirrors
 * the reference stop-condition verifier, constrained to a single no-tools
 * turn (svelka's side-question pattern), so it must answer from the
 * transcript alone.
 */
export function buildGoalJudgeMessage(condition: string): string {
	return `<system-reminder>
You are verifying a stop condition. Your task is to decide, from the conversation above ONLY, whether the agent has met the given condition.

CONSTRAINTS:
- No tools available; judge strictly from the transcript.
- Be skeptical: claims of completion without shown evidence (output, test result, file content) do NOT count as met.
- If the condition can never be satisfied (contradictory, refers to something that does not exist), set "impossible" to true.

Reply with ONLY a single JSON object, no prose, no code fence:
{"ok": true|false, "reason": "<one short sentence>", "impossible": true|false}
</system-reminder>

Condition to verify: "${condition}"`;
}

/** Parsed judge verdict. */
export interface GoalVerdict {
	ok: boolean;
	reason: string;
	impossible: boolean;
}

/**
 * Lenient parse of the judge's reply: take the first {...} block and read
 * ok/reason/impossible with safe fallbacks. Returns null when no usable JSON
 * is present (the caller treats that as a judge error, never as "met").
 */
export function parseGoalVerdict(text: string): GoalVerdict | null {
	const match = text.match(/\{[\s\S]*?\}/);
	if (!match) return null;
	try {
		const obj = JSON.parse(match[0]) as Record<string, unknown>;
		if (typeof obj.ok !== "boolean") return null;
		return {
			ok: obj.ok,
			reason: typeof obj.reason === "string" ? obj.reason : "",
			impossible: obj.impossible === true,
		};
	} catch {
		return null;
	}
}

/**
 * One-line audit record of a goal event, written to the session transcript
 * (system message) and, for verdicts, into the proof chain as a GoalCheck op.
 */
export function formatGoalRecord(
	event: "set" | "clear" | "check",
	condition: string,
	detail?: { checkNo?: number; verdict?: GoalVerdict; error?: string },
): string {
	const cond =
		condition.length > 160 ? `${condition.slice(0, 160)}...` : condition;
	if (event === "set") return `[goal] set: ${cond}`;
	if (event === "clear") return `[goal] cleared: ${cond}`;
	const v = detail?.verdict;
	const outcome = detail?.error
		? `error - ${detail.error}`
		: v?.impossible
			? "impossible"
			: v?.ok
				? "met"
				: "not met";
	const reason = v?.reason ? ` - ${v.reason}` : "";
	return `[goal] check ${detail?.checkNo ?? "?"}: ${outcome}${reason} (condition: ${cond})`;
}
/** Human-readable elapsed time for goal status lines ("3m 12s"). */
export function formatGoalElapsed(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${s % 60}s`;
	return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const goalCommand: LocalCommand = {
	type: "local",
	name: "goal",
	description:
		"Set a goal Nakata keeps working toward until it is met (e.g. /goal tests pass). /goal clear cancels; /goal alone shows status.",
	// The TUI owns the judge/re-fire cycle (only it can re-submit prompts);
	// headless is a single query, so a persistent goal is meaningless there.
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"/goal sets a stop condition inside the TUI: after every turn a judge checks it and Nakata keeps working until it holds. Examples:\n" +
				"  /goal all tests pass          (keep going until the condition is met)\n" +
				"  /goal clear                   (cancel the active goal)\n" +
				"  /goal                         (show the active goal)\n" +
				"It has no effect in headless (-p): a single query cannot loop.",
		};
	},
};
