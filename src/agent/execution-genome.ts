import { readEpisodeOutcomes } from "../evolution/store.ts";
import type { EpisodeOutcome, ToolTraceEntry } from "../evolution/types.ts";
import { inferExecutionStrategy, selectStrategyEvidence } from "./strategy-memory.ts";
import type { ExecutionPolicy } from "./adaptive-policy.ts";

export interface ExecutionGenome {
	readonly version: 1;
	readonly strategy: ExecutionPolicy;
	readonly toolSequence: readonly string[];
	readonly toolKinds: readonly string[];
	readonly mutationKinds: readonly string[];
	readonly verificationCategories: readonly string[];
	readonly parallelism: "serial" | "parallel" | "mixed";
	readonly recoveryCount: number;
	readonly taskFingerprint?: string;
}

export interface GenomeMutation {
	readonly kind: "swap-tools" | "change-strategy" | "change-verification";
	readonly value: string;
}

const SAFE_TOOL_LIMIT = 24;
const SAFE_MUTATION_LIMIT = 3;

export function genomeFromEpisode(episode: EpisodeOutcome): ExecutionGenome {
	const traces = [...episode.toolTrace].sort((a, b) => a.sequence - b.sequence).slice(0, SAFE_TOOL_LIMIT);
	const toolSequence = traces.map((entry) => entry.name);
	const hasPassedVerification = episode.checks.some((check) => check.status === "passed");
	const toolKinds = [...new Set(toolSequence.map((name) => normalizeToolKind(name, hasPassedVerification)))];
	const mutationKinds = [...new Set(episode.mutations.map((mutation) => mutation.kind))];
	const verificationCategories = [...new Set(episode.checks.map((check) => check.category).filter(Boolean) as string[])];
	const parallelism = detectParallelism(traces);
	return {
		version: 1,
		strategy: episode.strategy ?? inferExecutionStrategy(episode),
		toolSequence,
		toolKinds,
		mutationKinds,
		verificationCategories,
		parallelism,
		recoveryCount: countRecovery(traces),
		taskFingerprint: episode.taskFingerprint,
	};
}

function normalizeToolKind(name: string, hasPassedVerification: boolean): string {
	const value = name.toLowerCase();
	if (/write|edit|patch|apply/.test(value)) return "mutate";
	if (/test|check|verify|lint|build|compile/.test(value)) return "verify";
	// Shell inputs are hashed: only a recorded successful check can ground verification.
	if (hasPassedVerification && /(?:^|[./:_-])(?:bash|shell|terminal)(?:$|[./:_-])/.test(value)) return "verify";
	if (/grep|search|find|read|cat|list|glob|(?:^|[./:_-])ls(?:$|[./:_-])/.test(value)) return "explore";
	if (/git|diff|status/.test(value)) return "inspect-state";
	return "other";
}

function detectParallelism(traces: readonly ToolTraceEntry[]): ExecutionGenome["parallelism"] {
	const names = traces.map((entry) => entry.name.toLowerCase());
	const hasParallel = names.some((name) => /parallel|spawn|swarm/.test(name));
	if (!hasParallel) return "serial";
	return traces.length > 2 ? "mixed" : "parallel";
}

function countRecovery(traces: readonly ToolTraceEntry[]): number {
	let count = 0;
	for (let i = 1; i < traces.length; i++) {
		if (traces[i - 1]?.isError && !traces[i]?.isError) count++;
	}
	return count;
}

export function recombineGenomes(a: ExecutionGenome, b: ExecutionGenome): ExecutionGenome {
	if (a.taskFingerprint && b.taskFingerprint && a.taskFingerprint !== b.taskFingerprint) {
		throw new Error("genomes require matching task fingerprints");
	}
	return {
		version: 1,
		strategy: a.strategy,
		toolSequence: uniqueBounded([...a.toolSequence.slice(0, 12), ...b.toolSequence.slice(-12)], SAFE_TOOL_LIMIT),
		toolKinds: uniqueBounded([...a.toolKinds, ...b.toolKinds], SAFE_TOOL_LIMIT),
		mutationKinds: uniqueBounded([...a.mutationKinds, ...b.mutationKinds], SAFE_MUTATION_LIMIT),
		verificationCategories: uniqueBounded([...a.verificationCategories, ...b.verificationCategories], SAFE_TOOL_LIMIT),
		parallelism: a.parallelism === b.parallelism ? a.parallelism : "mixed",
		recoveryCount: Math.min(a.recoveryCount + b.recoveryCount, SAFE_MUTATION_LIMIT),
		taskFingerprint: a.taskFingerprint ?? b.taskFingerprint,
	};
}

export function boundedMutations(genome: ExecutionGenome): GenomeMutation[] {
	const mutations: GenomeMutation[] = [];
	const add = (kind: GenomeMutation["kind"], value: string) => {
		if (!mutations.some((item) => item.kind === kind && item.value === value)) {
			mutations.push({ kind, value });
		}
	};
	// Prioritize repeated recovery failures even when three other hints qualify.
	if (genome.recoveryCount >= 2) add("change-verification", "check-before-mutate");
	if (genome.toolKinds.includes("explore") && !genome.toolKinds.includes("verify")) {
		add("change-verification", "verify-after-explore");
	}
	if (genome.strategy !== "verify-first") add("change-strategy", "verify-first");
	const exploreCount = genome.toolSequence.filter((name) => normalizeToolKind(name, false) === "explore").length;
	if (genome.parallelism === "serial" && exploreCount >= 3) {
		add("swap-tools", "parallel-investigate");
	}
	return mutations.slice(0, SAFE_MUTATION_LIMIT);
}

function uniqueBounded(values: readonly string[], limit: number): string[] {
	return [...new Set(values)].slice(0, limit);
}

export function genomeSummary(genome: ExecutionGenome): string {
	return `strategy=${genome.strategy}; tools=${genome.toolKinds.join(",") || "none"}; verification=${genome.verificationCategories.join(",") || "none"}; parallelism=${genome.parallelism}; recovery=${genome.recoveryCount}`;
}


/** Choose the cleanest verified run; full traces expose wasted steps beyond the genome cap.
 * Costs only break ties after tool errors, recoveries and tool-step count.
 * The later run wins an otherwise exact tie (gentle recency preference). */
export function selectBestVerifiedEpisode(verified: readonly EpisodeOutcome[]): EpisodeOutcome | null {
	const runs = verified.filter((episode) => episode.outcome === "VERIFIED");
	let best: EpisodeOutcome | null = null;
	let bestScore: readonly number[] = [];
	for (const episode of runs) {
		const trace = [...episode.toolTrace].sort((a, b) => a.sequence - b.sequence);
		const tokens = episode.tokens.input + episode.tokens.output;
		const score = [
			trace.filter((entry) => entry.isError).length,
			countRecovery(trace),
			trace.length,
			Number.isFinite(tokens) && tokens >= 0 ? tokens : Number.POSITIVE_INFINITY,
			Number.isFinite(episode.durationMs) && episode.durationMs >= 0
				? episode.durationMs : Number.POSITIVE_INFINITY,
		];
		const comparison = score.findIndex((value, index) => value !== bestScore[index]);
		if (!best || comparison < 0 || score[comparison]! <= bestScore[comparison]!) {
			best = episode;
			bestScore = score;
		}
	}
	return best;
}

/** Build advisory runtime guidance only from verified, artifact-related episodes.
 * Exact task fingerprints take priority; verified traces may transfer across
 * paraphrases via GEN-027's conservative artifact similarity matching.
 * Mutations are hypotheses only and never auto-applied. */
export function synthesizeGenomeGuidance(options: { home: string; task: string }): string | null {
	let episodes: EpisodeOutcome[];
	try { episodes = readEpisodeOutcomes({ home: options.home }); } catch { return null; }
	const evidence = selectStrategyEvidence(options.task, episodes);
	if (!evidence || evidence.verified.length === 0) return null;
	const exemplar = selectBestVerifiedEpisode(evidence.verified.slice(-10));
	if (!exemplar) return null;
	const best = genomeFromEpisode(exemplar);
	const candidates = boundedMutations(best);
	return [
		"# Execution genome (advisory, verified history only)",
		evidence.transferred
			? `Derived from ${evidence.verified.length} verified run(s) using similarity-transferred artifact evidence (match ${Math.round(evidence.similarity * 100)}%).`
			: `Derived from ${evidence.verified.length} verified run(s) for this task fingerprint.`,
		`Observed pattern: ${genomeSummary(best)}.`,
		candidates.length > 0
			? `Bounded candidate experiments (consider, do not blindly execute): ${candidates.map((item) => `${item.kind}=${item.value}`).join("; ")}.`
			: "No bounded mutation candidate was identified from this genome.",
		"Treat this as a hypothesis, not proof that the pattern caused success. Preserve the user's constraints; verify any change independently. Never auto-apply a mutation or modify the harness policy itself.",
	].join("\n\n");
}
