export interface CanaryPolicy {
	enabled: boolean;
	calls: number;
	maxOutputTokens: number;
	model?: string;
}

function boundedInteger(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(`canary value must be an integer between ${min} and ${max}`);
	}
	return value;
}

/**
 * Live canary is deliberately opt-in and hard-bounded. Environment values can
 * lower the budget, but cannot raise it above three calls or 64 output tokens.
 */
export function resolveCanaryPolicy(env: NodeJS.ProcessEnv = process.env): CanaryPolicy {
	const model = env.SVELKA_CANARY_MODEL?.trim();
	return {
		enabled: env.SVELKA_LIVE_CANARY === "1",
		calls: boundedInteger(env.SVELKA_CANARY_CALLS, 2, 1, 3),
		maxOutputTokens: boundedInteger(env.SVELKA_CANARY_MAX_OUTPUT_TOKENS, 32, 8, 64),
		...(model ? { model } : {}),
	};
}

export const CANARY_MARKERS = [
	"SVELKA-CANARY-ONE",
	"SVELKA-CANARY-TWO",
	"SVELKA-CANARY-THREE",
] as const;
