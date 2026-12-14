// CostRouter: unified interface for model cost tracking and comparison.
//
// Intended flow:
//   1. The user sends a prompt → runQuery makes a model call
//   2. Token count + model name returned by the provider → recordCall()
//   3. costUsd is written to addUsage()
//   4. Shown in the TUI/headless cost bar: "💰 $0.002 · Sonnet 5 ~$0.015"

import { estimateModelCost, formatCost } from "./pricing.ts";

export interface ModelCallRecord {
	model: string;
	providerType: string;
	inputTokens: number;
	outputTokens: number;
	cacheHitTokens: number;
	cacheMissTokens: number;
	/** Optional timestamp for per-call breakdown */
	timestamp: number;
}

export interface SessionCostSummary {
	totalUsd: number;
	claudeCodeEquivalent: number;
	totalInput: number;
	totalOutput: number;
	calls: ModelCallRecord[];
}

let sessionCalls: ModelCallRecord[] = [];

export function initCostTracker(_cwd: string, _id: string): void {
	sessionCalls = [];
}

/**
 * Record a single model call and persist its cost to the session usage file.
 * Returns the cost in USD for immediate display.
 */
export function recordModelCall(
	model: string,
	providerType: string,
	inputTokens: number,
	outputTokens: number,
	cacheHitTokens = 0,
	cacheMissTokens = 0,
): number {
	const cost = estimateModelCost(
		model,
		inputTokens,
		outputTokens,
		providerType,
		cacheHitTokens,
		cacheMissTokens,
	);
	const rec: ModelCallRecord = {
		model,
		providerType,
		inputTokens,
		outputTokens,
		cacheHitTokens,
		cacheMissTokens,
		timestamp: Date.now(),
	};
	sessionCalls.push(rec);
	return cost;
}

/**
 * Get current session cost summary (for TUI cost bar).
 */
export function getSessionCostSummary(): SessionCostSummary {
	const totalUsd = sessionCalls.reduce((s, c) => {
		return s + estimateModelCost(
			c.model,
			c.inputTokens,
			c.outputTokens,
			c.providerType,
			c.cacheHitTokens,
			c.cacheMissTokens,
		);
	}, 0);
	const totalInput = sessionCalls.reduce((s, c) => s + c.inputTokens, 0);
	const totalOutput = sessionCalls.reduce((s, c) => s + c.outputTokens, 0);
	const claudeCodeEquivalent = sessionCalls.reduce((s, c) => {
		return s + estimateModelCost("claude-sonnet-5", c.inputTokens, c.outputTokens);
	}, 0);
	return { totalUsd, claudeCodeEquivalent, totalInput, totalOutput, calls: [...sessionCalls] };
}

/**
 * Format one line for the TUI cost indicator.
 */
export function formatCostBar(): string {
	const s = getSessionCostSummary();
	const actual = formatCost(s.totalUsd);
	const pct =
		s.claudeCodeEquivalent > 0
			? Math.round((1 - s.totalUsd / s.claudeCodeEquivalent) * 100)
			: 0;

	let line = `💰 ${actual}`;
	if (pct > 0) line += ` (${pct}% cheaper)`;
	if (s.calls.length > 0) {
		const last = s.calls[s.calls.length - 1];
		const lastCost = estimateModelCost(
			last.model,
			last.inputTokens,
			last.outputTokens,
			last.providerType,
			last.cacheHitTokens,
			last.cacheMissTokens,
		);
		line += ` · ${formatCost(lastCost)} this turn (${last.model.split("/").pop()})`;
	}
	return line;
}

/** Reset cost tracker (e.g. on /model switch). */
export function resetCostTracker(): void {
	sessionCalls = [];
}
