import { readEpisodeOutcomes } from "../evolution/store.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	rankExecutionStrategies,
	selectStrategyEvidence,
	type ExecutionStrategy,
} from "./strategy-memory.ts";

export type ExecutionPolicy = ExecutionStrategy;

export interface AdaptivePolicy {
	readonly initial: ExecutionPolicy;
	readonly alternatives: readonly ExecutionPolicy[];
	readonly confidence: number;
	readonly evidenceCount: number;
	readonly reason?: string;
}

export function synthesizeAdaptivePolicy(options: { home: string; task: string }): AdaptivePolicy | null {
	let episodes: EpisodeOutcome[];
	try {
		episodes = readEpisodeOutcomes({ home: options.home });
	} catch {
		return null;
	}
	const evidence = selectStrategyEvidence(options.task, episodes);
	if (!evidence) return null;
	const ranked = rankExecutionStrategies(evidence.matched);
	const best = ranked[0]!;
	return {
		initial: best.policy,
		alternatives: ranked.slice(1).map((entry) => entry.policy),
		confidence: Math.min(0.95, best.reliability) * (evidence.transferred ? 0.85 : 1),
		evidenceCount: evidence.verified.length,
		reason: evidence.transferred
			? "Similarity-transferred artifact evidence; confidence discounted to 85%."
			: "Exact task fingerprint evidence, including failures and blocked runs.",
	};
}

export function policyPrompt(policy: AdaptivePolicy): string {
	return [
		"# Adaptive execution policy",
		"Select **" + policy.initial + "** first from " + policy.evidenceCount +
			" independently verified relevant runs (confidence " + Math.round(policy.confidence * 100) + "%).",
		"If the current evidence stalls, the engine may deliberately switch to **" +
			(policy.alternatives[0] ?? "a materially different strategy") +
			"** rather than repeating the same path.",
		policy.reason ?? "",
		"The policy is a bounded hypothesis: current evidence, repository state, and independent verification always outrank historical preference.",
	].filter(Boolean).join("\n\n");
}

export function nextPolicy(policy: AdaptivePolicy, current: ExecutionPolicy): ExecutionPolicy | null {
	const sequence = [policy.initial, ...policy.alternatives];
	const index = sequence.indexOf(current);
	if (index < 0) return sequence[0] ?? null;
	return sequence[(index + 1) % sequence.length] ?? null;
}

/** Concrete, bounded instructions that make a policy switch operational. */
export function strategySwitchInstruction(strategy: ExecutionPolicy): string {
	switch (strategy) {
		case "explore-first":
			return "Map the relevant files and dependencies first. Inspect at least one artifact not used in the repeated path, then state the evidence that changes your hypothesis before editing.";
		case "verify-first":
			return "Define the smallest acceptance check now. Run or inspect that check before making another edit; use its concrete result to choose the next action.";
		case "minimal-change":
			return "Stop broad exploration. Choose one smallest targeted action that can distinguish the leading hypotheses, make no unrelated edits, and verify its result.";
	}
}
