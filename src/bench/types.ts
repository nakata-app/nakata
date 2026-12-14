/**
 * SvelkaBench types: first-class empirical evaluation of orchestration modes.
 *
 * Honest scope: the bench drives PRODUCTION decision code
 * (planSwarmIntelligence, parseWorkerEvidence) with deterministic scripted
 * executors. Executor quality (model turns, tokens, tool calls) is simulated
 * from seeded draws and measures orchestration mechanics, NOT live model
 * quality. Never present bench numbers as model benchmark scores.
 */

export type BenchMode = "baseline" | "orchestrated" | "orchestrated-verifier" | "learned-policy";

export type BenchTaskClass =
	| "exploration"
	| "bugfix"
	| "feature"
	| "refactor"
	| "test-repair"
	| "migration"
	| "security"
	| "performance"
	| "adversarial-state"
	| "recovery-resume";

export interface BenchTask {
	/** Stable id within the fixture; deps reference these keys. */
	key: string;
	title: string;
	description: string;
	taskClass: BenchTaskClass;
	readOnly: boolean;
	deps: string[];
	/** Simulated executor cost when the task is attempted. */
	cost: { toolCalls: number; turns: number; tokens: number; contextChars: number };
}

export interface BenchRates {
	/** Probability an attempt claims completion without valid evidence. */
	falseClaimRate: number;
	/** Probability an attempt crashes (recoverable, retryable). */
	crashRate: number;
	/** Probability a verifier verdict is wrong (miss or false alarm). */
	verifierErrorRate: number;
}

export interface BenchFixture {
	name: string;
	taskClass: BenchTaskClass;
	description: string;
	tasks: BenchTask[];
	rates: BenchRates;
	maxRetries: number;
}

export type BenchTaskStatus = "done" | "failed" | "blocked";

export interface BenchTaskRecord {
	key: string;
	attempts: number;
	status: BenchTaskStatus;
	/** True when an independent verifier explicitly passed this task. */
	verified: boolean;
	/** True when a false completion claim was accepted (the core anti-goal). */
	falseAccepted: boolean;
}

export interface BenchMetrics {
	/** Share of tasks correctly done in the simulation, excluding false accepts (0..1). */
	taskSuccess: number;
	/** Share of done write tasks explicitly verified (0..1, 1 when none). */
	verificationSuccess: number;
	/** Dependents executed despite failed deps + slipped false claims. */
	regressionCount: number;
	incorrectCompletionClaims: number;
	toolCalls: number;
	modelTurns: number;
	tokens: number;
	/** CPU/wall time of this simulation, NOT live agent latency. */
	wallDurationMs: number;
	retries: number;
	workerCount: number;
	contextChars: number;
	unnecessaryEdits: number;
	recoveryEvents: number;
}

export interface BenchEpisodeResult {
	/** Emitted by the simulator; never a live model quality measurement. */
	measurement?: "simulation";
	/** False until real lesson replay is implemented; no artificial benefit factors. */
	learningApplied?: boolean;
	fixture: string;
	taskClass: BenchTaskClass;
	mode: BenchMode;
	seed: number;
	metrics: BenchMetrics;
	tasks: BenchTaskRecord[];
	complexity: string;
}