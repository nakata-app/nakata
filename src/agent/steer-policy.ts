// Steering policy: how hard the engine nudges a model that stops early or
// works silently. Kept out of the run loop so the thresholds and the model
// classification can be unit-tested without driving a provider.

/**
 * Silent-tool guard: how many consecutive turns may call tools while producing
 * ZERO assistant narration before the engine mechanically nudges the model to
 * explain what it is doing. This enforces the prompt's think_then_act /
 * phased_execution contract at the engine level, so a model that drifts into a
 * wordless tool spree gets one corrective steering message instead of leaving
 * the user staring at a stack of unexplained tool cards. 0 disables the guard.
 * env override: SVELKA_SILENT_TOOL_THRESHOLD (default 2 = tolerate one silent
 * turn, nudge on the second).
 */
export const SILENT_TOOL_THRESHOLD = ((): number => {
	const raw = Number(process.env.SVELKA_SILENT_TOOL_THRESHOLD);
	return Number.isFinite(raw) && raw >= 0 ? raw : 2;
})();

/**
 * Empty-post-tool guard: how many times the engine nudges a model that returned
 * tool results but no user-facing prose before giving up and emitting the
 * "session preserved" fallback. A local model that stops early often needs more
 * than one corrective nudge to actually consume the results and answer; a single
 * retry was too eager to declare the turn dead. env override:
 * SVELKA_EMPTY_POST_TOOL_NUDGE_LIMIT (default 3).
 */
export const EMPTY_POST_TOOL_NUDGE_LIMIT = ((): number => {
	const raw = Number(process.env.SVELKA_EMPTY_POST_TOOL_NUDGE_LIMIT);
	return Number.isFinite(raw) && raw >= 1 ? raw : 3;
})();

/** Short unified steering line. All guards share one wording so weak models
 *  see a repeated pattern instead of five different instructions. */
export const STEER_CONTINUE =
	"[system] Continue: call the next tool or give a short final answer. A progress sentence never ends the turn.";

export const STEER_MISSING_ANSWER =
	"[system] Your last response ended without a user-facing answer. Continue unfinished work with actual tool calls, using the results already available. Otherwise give a short answer in the final answer channel (content), not only in reasoning. Do not repeat completed tools or claim unverified success.";

export type SteerProfile = {
	budget: number;
	silentOff: boolean;
	emptyLimit: number;
};

/** Automatic routing by model id. Strong models get minimal steering,
 *  weak/small models keep full guards. Unknown ids fall to medium.
 *  Explicit SVELKA_STEER_BUDGET always wins over the profile. */
export function steerProfileFor(model: string): SteerProfile {
	const m = (model ?? "").toLowerCase();
	const strong =
		m.includes("muse-spark") ||
		m.includes("fable") ||
		m.includes("gpt-6-astra") ||
		m.includes("gpt-5.6") ||
		m.includes("grok-4") ||
		m.includes("kimi-k3") ||
		m.includes("minimax-m3");
	if (strong) return { budget: 2, silentOff: true, emptyLimit: 1 };
	const weak =
		m.includes("flash") ||
		m.includes("lite") ||
		m.includes("instant") ||
		m.includes("3b") ||
		m.includes("8b") ||
		m.includes("7b") ||
		m.includes("13b") ||
		m.startsWith("groq/");
	if (weak) return { budget: 4, silentOff: false, emptyLimit: 2 };
	return { budget: 3, silentOff: false, emptyLimit: 2 };
}

export function steerBudgetOverride(): number | undefined {
	const raw = Number(process.env.SVELKA_STEER_BUDGET);
	return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}
