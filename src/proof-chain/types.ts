// Svelka Proof Chain, types.
// Commit-anchored Blake3 hash chain: every git commit generates a numbered,
// cryptographically verifiable receipt. A notary, not a gate.

export interface ToolOp {
	tool: string;
	inputHash: string;
	sessionId: string;
	repoCwd: string;
	filePath?: string;
	command?: string;
	timestamp: number;
	/** Model that issued this op, read from the session transcript at hook time. */
	model?: string;
	/** Deterministic seed used for this agent call. Enables third-party replay
	 *  verification: same seed + same model → same output (temperature=0). */
	seed?: number;
}

export interface CommitIntent {
	sessionId: string;
	inputHash: string;
	preHead: string;
	repoCwd: string;
	/** Exact model supplied by the Svelka runtime at PreToolUse. */
	model: string;
	/** Provider supplied by the same runtime event, when available. */
	provider?: string;
	timestamp: number;
}

export interface CommitReceipt {
	/** Omitted on historical receipts. Version 2 authenticates the full payload. */
	hashVersion?: 2;
	seq: number;
	commitHash: string;
	prevCommitHash: string;
	prevProofHash: string;
	diffHash: string;
	toolOpsHash: string;
	toolOps: {
		write: number;
		edit: number;
		bash: string[];
		/** Op count per model, so a commit spanning a model switch (e.g. /model
		 *  mid-session) shows who did what, not just the commit-time model. */
		byModel: Record<string, number>;
	};
	provenance: {
		model: string;
		provider?: string;
		userPromptHash: string;
		reasoningHash?: string;
		/** Deterministic seed used for the commit-triggering agent call. */
		seed?: number;
		/** Commitments made by the agent before executing (plan hashes). */
		commitments?: string[];
	};
	hash: string;
	/** Ed25519 signature over hash. New receipts are always signed. */
	signature?: string;
	signerPublicKey?: string;
	signerKeyId?: string;
	nonce: string;
	timestamp: number;
	sessionId: string;
}

export interface ChainState {
	lastSeq: number;
	lastHash: string;
	lastCommitHash: string;
	pendingOps: ToolOp[];
	commitIntents: CommitIntent[];
	/** Agent commitments (plan hashes) awaiting verification. */
	commitments: { hash: string; sessionId: string; timestamp: number }[];
	totalCommits: number;
	totalOps: number;
}

export interface ProofChainSettings {
	enabled?: boolean;
	storePath?: string;
	/** Test-only crash injection used by the hermetic WAL recovery smoke. */
	_testCrashAfterChain?: boolean;
}

export const GENESIS_HASH = "svelka-proof-chain-v1";
export const GENESIS_PREV = "0".repeat(64);
export const DOMAIN = "svelka-pc-v1";
