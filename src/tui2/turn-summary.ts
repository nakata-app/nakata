import type { TurnSummary } from "./view-state.ts";

/**
 * Status word + tone for a just-finished turn.
 *
 * A turn that never reached a terminal event was aborted (Esc) — it must not
 * read as a success. A turn that finished is "Done": the user opted out of
 * verdict surfaces, so pending-background turns display as Done instead of a
 * "No verdict" badge; the internal outcome stays INCONCLUSIVE for callers
 * that need it, only the user-facing label is neutral.
 */
export function turnSummaryLabel(
	outcome: string | undefined,
	errored: boolean,
	closed: boolean,
): { label: string; tone: "ok" | "error" } {
	if (errored) return { label: "Failed", tone: "error" };
	if (!closed) return { label: "Interrupted", tone: "error" };
	switch (outcome) {
		case "VERIFIED":
			return { label: "Completed", tone: "ok" };
		case "FAILED":
			return { label: "Failed", tone: "error" };
		case "BLOCKED":
			return { label: "Blocked", tone: "error" };
		case "INCONCLUSIVE":
			return { label: "Done", tone: "ok" };
		default:
			return { label: "Done", tone: "ok" };
	}
}

/** Closing line for a finished turn: what happened, how long, how many tokens. */
export function buildTurnSummary(input: {
	outcome: string | undefined;
	errored: boolean;
	closed: boolean;
	elapsedMs: number;
	tokens: { input: number; output: number } | undefined;
}): TurnSummary {
	const { label, tone } = turnSummaryLabel(input.outcome, input.errored, input.closed);
	return {
		label,
		tone,
		elapsedMs: Math.max(0, input.elapsedMs),
		...(input.tokens ? { tokens: input.tokens } : {}),
	};
}
