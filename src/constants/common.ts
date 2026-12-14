// PORT-NOTE: getSessionStartDate / getLocalISODate. Used by the system prompt's
// date-aware branch. (getLocalMonthYear is omitted here, unused by the prompt path.)

let _sessionStartDate: string | undefined;

/**
 * Default per-run backstop for the agentic loop. Callers and env may override.
 * Infinity = no count-based cap: the loop runs until the
 * model finishes, the user interrupts (Esc), the Auto Mode wall-clock budget
 * (maxMs) expires, or the doom-loop guard fires. Explicit --max-turns /
 * SVELKA_MAX_TURNS still cap the run.
 */
export const DEFAULT_MAX_TURNS = Infinity;

// Returns the LOCAL date in ISO format (YYYY-MM-DD).
export function getLocalISODate(): string {
	// Date override (test / reproducibility hook).
	if (process.env.SVELKA_OVERRIDE_DATE) {
		return process.env.SVELKA_OVERRIDE_DATE!;
	}

	const now = new Date();
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

// Cached once per process so the prompt date is stable within a session.
export function getSessionStartDate(): string {
	if (_sessionStartDate === undefined) {
		_sessionStartDate = getLocalISODate();
	}
	return _sessionStartDate;
}
