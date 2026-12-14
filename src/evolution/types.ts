export type EpisodeOutcomeStatus =
	| "VERIFIED"
	| "FAILED"
	| "BLOCKED"
	| "INCONCLUSIVE";

export interface RepositoryAttestation {
	cwdDigest: string;
	initialHead: string | null;
	attestation: string;
}

export interface AuthoritativeToolEvidence {
	sequence: number;
	name: string;
	resultHash: string;
}

export interface ToolTraceEntry {
	sequence: number;
	name: string;
	inputHash: string;
	resultHash: string;
	isError: boolean;
	durationMs: number;
}

export interface WorkspaceMutation {
	path: string;
	kind: "added" | "modified" | "deleted";
	beforeHash?: string;
	afterHash?: string;
}

export type CheckScope = "PROJECT" | "GOAL" | "ACT" | "ADVISORY";

export type CheckCategory =
	| "TYPECHECK"
	| "BUILD"
	| "COMPILE"
	| "TEST"
	| "LINT"
	| "RUNTIME"
	| "INTEGRATION"
	| "VISUAL"
	| "CUSTOM";

export interface VerificationCheck {
	name: string;
	status: "passed" | "failed" | "inconclusive" | "not_applicable";
	required: boolean;
	durationMs: number;
	outputHash?: string;
	/** Stable identifier for the check, used by the goal lifecycle to bind a
	 *  passed check to an acceptance criterion by EXPLICIT identity rather than
	 *  by fuzzy name matching. Absent on ad-hoc checks; a criterion can only be
	 *  verified by a check that carries an id in its `required_checks`. */
	checkId?: string;
	/** Explicit blocking scope. When absent (legacy records), the reconciler
	 *  treats the check as UNKNOWN scope: it may verify a goal criterion by id,
	 *  but a failure is NOT auto-promoted to a project-wide blocker. */
	scope?: CheckScope;
	/** Optional machine-readable category (display + policy hints). */
	category?: CheckCategory;
}

/**
 * Return only the latest attempt for each check identity, in chronological
 * order. Explicit ids never collide with untagged command identities; for
 * untagged checks, only the exact normalized command + scope can supersede.
 * The source array remains append-only for episode auditing.
 */
export function latestVerificationChecks(
	checks: readonly VerificationCheck[],
): VerificationCheck[] {
	const identity = (check: VerificationCheck): string =>
		check.checkId
			? `id:${check.checkId}`
			: `cmd:${check.scope ?? ""}:${check.name.trim().replace(/\s+/g, " ")}`;
	const latestIndexById = new Map<string, number>();
	for (const [index, check] of checks.entries()) {
		latestIndexById.set(identity(check), index);
	}
	return checks.filter(
		(check, index) => latestIndexById.get(identity(check)) === index,
	);
}

export interface CompletionEvidence {
	evidenceComplete: boolean;
	expectedMutation: boolean;
	mutations: WorkspaceMutation[];
	tests: VerificationCheck[];
	/** Repository state captured around the episode, when cwd is a git repo. */
	repository?: {
		initialHead: string | null;
		currentHead: string | null;
	};
	/** Stable workspace snapshots used when no commit was produced. */
	workspace?: {
		beforeHash: string;
		afterHash: string;
	};
	stopReason?: string;
	/** The turn's own account of why a test file was removed or rewritten. Read
	 *  only when a test file actually moved; absent leaves the evidence layer to
	 *  reject the claim, which is the honest default. */
	testChangeJustification?: string;
	userInputRequired: boolean;
	/** Number of successfully completed, non-error tool calls. This is evidence,
	 *  not merely an attempt counter: denied/failed/cancelled calls do not count. */
	toolCallCount?: number;
	/** Number of tool calls attempted/observed, including failed or still-pending
	 *  calls. Used for control-flow classification (work vs conversation), never
	 *  as proof that work completed successfully. */
	attemptedToolCallCount?: number;
	/** True when at least one workspace-mutating tool (Write/Edit/Bash-write) ran. */
	sawMutatingTool?: boolean;
	/** Successful non-mutating tool results that can support a read-only claim. */
	authoritativeToolEvidence?: AuthoritativeToolEvidence[];
	/** The model's final text asserted the task was completed ("done", "fixed",
	 *  "updated", ...) yet no mutating tool ran and no verifiable evidence was
	 *  produced. This flags the "half-finish then declare done" case so the gate
	 *  does not wave it through as a conversational turn. Optional: absent/false
	 *  on ordinary chat turns, so it never forces a false retry. */
	claimedCompletionWithoutWork?: boolean;
	/** The model's final text ANNOUNCED more work it intended to do ("now I'll
	 *  run the tests", "devam ediyorum", "next step…") but the turn ended with no
	 *  tool call. Signals a progress update mistaken for a final answer: the gate
	 *  must keep executing rather than finalize (a progress update never ends the
	 *  turn). Ignored when the task is verifiably complete or hard-blocked. */
	continuationIntent?: boolean;
}

export interface EpisodeOutcome {
	version: 1;
	episodeId: string;
	sessionId: string;
	repository: RepositoryAttestation;
	hashes: {
		model: string;
		prompt: string;
		toolSchema: string;
	};
	toolTrace: ToolTraceEntry[];
	workspace: {
		beforeHash: string;
		afterHash: string;
	};
	mutations: WorkspaceMutation[];
	checks: VerificationCheck[];
	stopReason: string;
	/** Stable normalized task identity used only for bounded strategy learning. */
	taskFingerprint?: string;
	/** Strategy selected for this run, when the runtime had a recommendation. */
	strategy?: "explore-first" | "verify-first" | "minimal-change";
	durationMs: number;
	tokens: { input: number; output: number };
	costUsd: number;
	outcome: EpisodeOutcomeStatus;
	startedAt: string;
	finishedAt: string;
}

export interface CompletionGateContext {
	messages: import("../types/core.ts").ConversationMessage[];
	attempt: number;
	stopReason?: string;
}

export type CompletionGateDecision =
	| { action: "retry"; evidence: string }
	| {
			action: "complete";
			outcome: EpisodeOutcomeStatus;
			evidence: string;
			completionEvidence: CompletionEvidence;
	  };

export interface CompletionGate {
	maxCorrectiveRetries: number;
	evaluate(context: CompletionGateContext): Promise<CompletionGateDecision>;
}

export interface EvaluationBudget {
	maxTurns: number;
	maxTokens: number;
	maxMs: number;
	maxCostUsd: number;
}

export interface EvaluationArmConfig {
	command: string[];
	verify: string[];
	/** Arm-local experiment flags. Applied only to the candidate/baseline command,
	 * never to the verifier, so a variant cannot change its own judge. */
	env?: Record<string, string>;
}

export interface EvaluationMetrics {
	taskSuccess: boolean;
	falseDone: boolean;
	testPass: boolean;
	userIntervention: number;
	repeatedToolRatio: number;
	tokens: number | null;
	durationMs: number;
	costUsd: number | null;
}

export interface EvaluationArmResult {
	name: "baseline" | "candidate";
	model: string;
	budget: EvaluationBudget;
	worktree: string;
	worktreeExistsAfter: boolean;
	exitCode: number;
	verifyExitCode: number;
	metrics: EvaluationMetrics;
}

export interface EvolutionEvaluationResult {
	version: 1;
	taskId: string;
	repositoryHead: string;
	startedAt: string;
	finishedAt: string;
	baseline: EvaluationArmResult;
	candidate: EvaluationArmResult;
}