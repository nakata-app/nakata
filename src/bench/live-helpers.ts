// Protocol helpers for live headless coding-suite evaluations.

export interface EvalMetricsPayload {
	tokens: number;
	costUsd: number;
	repeatedToolRatio: number;
	userIntervention: number;
}

export type EvalMetricsParse =
	| { status: "ok"; metrics: EvalMetricsPayload }
	| { status: "missing" | "malformed" };

export interface LiveEvalEnvConfig {
	model: string;
	maxTurns: number;
	environment?: Record<string, string>;
}

/** Build the child environment while keeping the evaluation protocol authoritative. */
export function buildLiveEnv(
	config: LiveEvalEnvConfig,
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return {
		...baseEnv,
		...(config.environment ?? {}),
		SVELKA_EVAL_MODEL: config.model,
		SVELKA_EVAL_MAX_TURNS: String(config.maxTurns),
		SVELKA_EVAL_METRICS: "1",
	};
}

/** Parse the machine-readable protocol strictly; missing evidence is not 0. */
export function parseEvalMetrics(stdout: string): EvalMetricsParse {
	const line = stdout
		.split("\n")
		.findLast((value) => value.startsWith("SVELKA_EVAL_METRICS="));
	if (!line) return { status: "missing" };
	try {
		const value: unknown = JSON.parse(line.slice("SVELKA_EVAL_METRICS=".length));
		if (value === null || typeof value !== "object") return { status: "malformed" };
		const record = value as Record<string, unknown>;
		const numbers = [
			record.tokens,
			record.costUsd,
			record.repeatedToolRatio,
			record.userIntervention,
		];
		if (!numbers.every((number): number is number => typeof number === "number" && Number.isFinite(number))) {
			return { status: "malformed" };
		}
		const [tokens, costUsd, repeatedToolRatio, userIntervention] = numbers;
		if (tokens < 0 || costUsd < 0 || repeatedToolRatio < 0 || repeatedToolRatio > 1 || userIntervention < 0) {
			return { status: "malformed" };
		}
		return {
			status: "ok",
			metrics: {
				tokens,
				costUsd,
				repeatedToolRatio,
				userIntervention,
			},
		};
	} catch {
		return { status: "malformed" };
	}
}
