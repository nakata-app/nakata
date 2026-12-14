// Wall-clock budget pacing and tool-deadline helpers for runAgent (engine.ts).
// Keeps long autonomous runs (benchmarks, unattended jobs) aware of elapsed
// time at append-only turn boundaries (preserving prompt-cache prefixes) and
// bounds in-flight tool execution to the remaining run deadline.

export const WALL_CLOCK_MIN_PACING_MS = 60_000;
export const WALL_CLOCK_MIN_FINALIZE_MS = 120_000;
export const WALL_CLOCK_FINALIZE_MAX_RESERVE_MS = 45_000;
export const WALL_CLOCK_FINALIZE_MIN_RESERVE_MS = 5_000;
export const WALL_CLOCK_FINALIZE_RESERVE_FRACTION = 0.05;

export interface WallClockBudgetOptions {
	minPacingMs?: number;
	minFinalizeMs?: number;
	finalizeReserveMs?: number;
}

export interface WallClockBudgetState {
	readonly startMs: number;
	readonly maxMs: number;
	readonly deadlineMs: number;
	readonly pacingEnabled: boolean;
	readonly finalizeEnabled: boolean;
	readonly finalizeReserveMs: number;
	warned50: boolean;
	warned75: boolean;
	warned90: boolean;
	finalizing: boolean;
}

export interface WallClockStepDecision {
	kind: "checkpoint" | "finalize";
	level?: 50 | 75 | 90;
	message: string;
}

export function formatDurationCompact(ms: number): string {
	const totalSec = Math.max(0, Math.round(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const totalMin = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	if (totalMin < 60) return sec === 0 ? `${totalMin}m` : `${totalMin}m ${sec}s`;
	const hours = Math.floor(totalMin / 60);
	const remMin = totalMin % 60;
	return remMin === 0 ? `${hours}h` : `${hours}h ${remMin}m`;
}

export function createWallClockBudget(
	maxMs: number | undefined,
	now = Date.now(),
	options?: WallClockBudgetOptions,
): WallClockBudgetState | null {
	if (maxMs === undefined || !Number.isFinite(maxMs) || maxMs <= 0) return null;
	const minPacingMs = options?.minPacingMs ?? WALL_CLOCK_MIN_PACING_MS;
	const minFinalizeMs = options?.minFinalizeMs ?? WALL_CLOCK_MIN_FINALIZE_MS;
	const defaultReserve = Math.min(
		WALL_CLOCK_FINALIZE_MAX_RESERVE_MS,
		Math.max(
			WALL_CLOCK_FINALIZE_MIN_RESERVE_MS,
			Math.floor(maxMs * WALL_CLOCK_FINALIZE_RESERVE_FRACTION),
		),
	);
	const finalizeReserveMs = Math.min(
		Math.floor(maxMs * 0.25),
		options?.finalizeReserveMs ?? defaultReserve,
	);
	return {
		startMs: now,
		maxMs,
		deadlineMs: now + maxMs,
		pacingEnabled: maxMs >= minPacingMs,
		finalizeEnabled: maxMs >= minFinalizeMs && finalizeReserveMs > 0,
		finalizeReserveMs,
		warned50: false,
		warned75: false,
		warned90: false,
		finalizing: false,
	};
}

/**
 * Evaluate monotonic wall-clock milestones at a safe turn boundary.
 * Fires at most one message per turn (jumping straight to the highest reached
 * threshold if a long command crossed multiple boundaries) and enters one-way
 * tool-free finalization just before hard deadline expiry.
 */
export function evaluateWallClockBudget(
	state: WallClockBudgetState | null,
	now = Date.now(),
): WallClockStepDecision | null {
	if (!state || state.finalizing) return null;
	const elapsed = Math.max(0, now - state.startMs);
	const remaining = Math.max(0, state.deadlineMs - now);
	const fraction = elapsed / state.maxMs;
	const totalLabel = formatDurationCompact(state.maxMs);
	const remLabel = formatDurationCompact(remaining);

	if (state.finalizeEnabled && remaining > 0 && remaining <= state.finalizeReserveMs) {
		state.warned50 = true;
		state.warned75 = true;
		state.warned90 = true;
		state.finalizing = true;
		return {
			kind: "finalize",
			message:
				`[system] Time budget nearly exhausted (${remLabel} remaining of ${totalLabel}). ` +
				"Tools are now disabled for this final pass. Summarize your completed changes, " +
				"verification status, and any remaining issues concisely now.",
		};
	}

	if (!state.pacingEnabled) return null;

	if (fraction >= 0.9 && !state.warned90) {
		state.warned50 = true;
		state.warned75 = true;
		state.warned90 = true;
		return {
			kind: "checkpoint",
			level: 90,
			message:
				`[system] Time budget CRITICAL: ~90% elapsed (${remLabel} remaining of ${totalLabel}). ` +
				"Stop open-ended exploration immediately. Ensure all required deliverables are saved " +
				"in their best working state, run one quick verification check if time allows, and " +
				"finish with a concise summary.",
		};
	}

	if (fraction >= 0.75 && !state.warned75) {
		state.warned50 = true;
		state.warned75 = true;
		return {
			kind: "checkpoint",
			level: 75,
			message:
				`[system] Time budget checkpoint: ~75% elapsed (${remLabel} remaining of ${totalLabel}). ` +
				"Prioritize getting the required deliverables into a working, verified state over " +
				"further speculation. Fix the highest-impact remaining failure and verify end-to-end.",
		};
	}

	if (fraction >= 0.5 && !state.warned50) {
		state.warned50 = true;
		return {
			kind: "checkpoint",
			level: 50,
			message:
				`[system] Time budget checkpoint: ~50% elapsed (${remLabel} remaining of ${totalLabel}). ` +
				"Shift from exploration to implementation and verification; avoid repeating near-identical probes.",
		};
	}

	return null;
}

export interface ToolDeadlineHandle {
	readonly signal: AbortSignal | undefined;
	readonly expiredBeforeStart: boolean;
	timedOut: () => boolean;
	cleanup: () => void;
}

/**
 * Bound a single tool execution turn to the remaining run wall-clock deadline
 * without conflating deadline aborts with caller/user cancellation.
 */
export function createToolDeadlineSignal(
	deadlineMs: number | null,
	callerSignal?: AbortSignal,
	now = Date.now(),
): ToolDeadlineHandle {
	if (deadlineMs === null) {
		return {
			signal: callerSignal,
			expiredBeforeStart: false,
			timedOut: () => false,
			cleanup: () => {},
		};
	}
	const remaining = deadlineMs - now;
	if (remaining <= 0) {
		return {
			signal: callerSignal,
			expiredBeforeStart: true,
			timedOut: () => true,
			cleanup: () => {},
		};
	}
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), Math.min(remaining, 2_147_483_647));
	const signal = callerSignal ? AbortSignal.any([callerSignal, ac.signal]) : ac.signal;
	return {
		signal,
		expiredBeforeStart: false,
		timedOut: () => ac.signal.aborted && !callerSignal?.aborted,
		cleanup: () => clearTimeout(timer),
	};
}
