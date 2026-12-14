// Taint Firewall, types.
// Indirect prompt injection defense: content returned by tools/MCP/web is
// UNTRUSTED data, not instructions. This layer marks it, scans it for
// instruction-injection, and (non-destructively) fences it before it re-enters
// the model's context. Mirrors the append-only ledger pattern used by
// refusal-ledger and proof-chain.

/** Where a piece of content came from, ordered by how much it should be trusted. */
export type TrustLevel = "trusted" | "untrusted";

/** Coarse risk band derived from the weighted signal score. */
export type RiskBand = "none" | "low" | "medium" | "high";

/** A single injection indicator that fired during a scan. */
export interface TaintSignal {
	/** Stable id for the rule, e.g. "override.ignore-previous". */
	id: string;
	/** Human-readable one-liner. */
	label: string;
	/** Contribution to the total score (higher = more dangerous). */
	weight: number;
	/** The matched excerpt (already length-capped), for evidence. */
	match: string;
	/** True if the match only surfaced after decoding (base64/zero-width/etc). */
	viaDecode?: boolean;
}

export interface TaintVerdict {
	risk: RiskBand;
	/** Sum of fired signal weights. */
	score: number;
	signals: TaintSignal[];
	/** Which decoders altered the text before scanning (for transparency). */
	decodersApplied: string[];
}

/** One append-only ledger row. */
export interface TaintRecord {
	seq: number;
	timestamp: number;
	sessionId: string;
	toolName: string;
	source: TrustLevel;
	risk: RiskBand;
	score: number;
	signalIds: string[];
	/** Short redacted sample of the offending text. */
	sample: string;
}

export interface TaintLedgerState {
	lastSeq: number;
	total: number;
	byRisk: Record<RiskBand, number>;
}
