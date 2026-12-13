// Eval-metrics computation for the SVELKA_EVAL_METRICS protocol.
//
// The evolution evaluator and the AGI live arm read one machine-readable
// line from the headless child's stdout to score an arm without parsing the
// human narration. This module is the pure core (no process I/O) so it is
// unit-testable without importing the headless entrypoint.

import { estimateCost } from "../session/usage.ts";
import type { TokenUsage } from "../types/core.ts";

export interface EvalMetrics {
	userIntervention: number;
	repeatedToolRatio: number;
	toolCalls: number;
	duplicateToolCalls: number;
	tokens: number;
	costUsd: number;
}

export interface EvalPricingContext {
	providerType: string;
	model: string;
}

/** Repeated-tool ratio = duplicate tool calls (same name+input) / total
 *  calls, a cheap loop-detection signal. Tokens sum input+output+cache. */
export function computeEvalMetrics(
	toolCallKeys: readonly string[],
	usage: TokenUsage | undefined,
	pricing?: EvalPricingContext,
): EvalMetrics {
	const total = toolCallKeys.length;
	const unique = new Set(toolCallKeys).size;
	const repeatedToolRatio = total > 0 ? (total - unique) / total : 0;
	const tokens =
		(usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheHit ?? 0) + (usage?.cacheMiss ?? 0);
	const costUsd = usage && pricing
		? estimateCost(
			pricing.providerType,
			pricing.model,
			usage.input,
			usage.output,
			usage.cacheHit ?? 0,
			usage.cacheMiss ?? 0,
		)
		: 0;
	return {
		userIntervention: 0,
		repeatedToolRatio,
		toolCalls: total,
		duplicateToolCalls: total - unique,
		tokens,
		costUsd,
	};
}
