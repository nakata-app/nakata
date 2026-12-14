// Svelka Advisor — config resolution.
//
// Reads advisor.* out of the merged Settings cascade (src/config/settings.ts).
// Defaults are chosen so EXISTING users are unaffected: the advisor is disabled
// by default; enabling it never changes behaviour until a provider is wired.
//
// failureMode default = "open": the advisor is an OPTIONAL supervisory layer.
// An optional supervisor that is unavailable must not brick the worker — so on
// provider/timeout failure we fail OPEN (worker proceeds, event logged). A team
// that wants the advisor to be a hard gate sets failureMode: "closed".

export type AdvisorFailureMode = "open" | "closed";

export interface AdvisorConfig {
	enabled: boolean;
	/** Provider id: "manual" today; "chatgpt-browser" in M2. */
	provider: string;
	reviewPlan: boolean;
	reviewFailures: boolean;
	reviewCompletion: boolean;
	timeoutMs: number;
	maxReviewsPerTask: number;
	failureMode: AdvisorFailureMode;
}

export const ADVISOR_DEFAULTS: AdvisorConfig = {
	enabled: false,
	provider: "manual",
	reviewPlan: true,
	reviewFailures: true,
	reviewCompletion: true,
	timeoutMs: 180_000,
	maxReviewsPerTask: 3,
	failureMode: "open",
};

function bool(v: unknown, fallback: boolean): boolean {
	return typeof v === "boolean" ? v : fallback;
}
function num(v: unknown, fallback: number): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}
function str(v: unknown, fallback: string): string {
	return typeof v === "string" && v.length > 0 ? v : fallback;
}

/**
 * Resolve advisor config from a settings object (the merged cascade). Unknown or
 * malformed keys fall back to defaults — never throws, so bad settings degrade
 * gracefully instead of crashing startup.
 */
export function resolveAdvisorConfig(settings: Record<string, unknown> = {}): AdvisorConfig {
	const raw = (settings.advisor ?? {}) as Record<string, unknown>;
	const failureMode: AdvisorFailureMode =
		raw.failureMode === "closed" ? "closed" : ADVISOR_DEFAULTS.failureMode;
	return {
		enabled: bool(raw.enabled, ADVISOR_DEFAULTS.enabled),
		provider: str(raw.provider, ADVISOR_DEFAULTS.provider),
		reviewPlan: bool(raw.reviewPlan, ADVISOR_DEFAULTS.reviewPlan),
		reviewFailures: bool(raw.reviewFailures, ADVISOR_DEFAULTS.reviewFailures),
		reviewCompletion: bool(raw.reviewCompletion, ADVISOR_DEFAULTS.reviewCompletion),
		timeoutMs: num(raw.timeoutMs, ADVISOR_DEFAULTS.timeoutMs),
		maxReviewsPerTask: num(raw.maxReviewsPerTask, ADVISOR_DEFAULTS.maxReviewsPerTask),
		failureMode,
	};
}
