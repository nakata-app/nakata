// act/mirror.ts — M2 passive durable mirror of a real query execution.
//
// The Act OBSERVES execution; it does NOT decide it. This helper wires the M1
// ActStore into runQuery as a write-side-only mirror: open one Act per query,
// record progress events, and close it into the terminal status the EXISTING
// runtime already decided. Nothing reads Act.status to steer execution — that is
// M3+.
//
// FAIL-SAFE POLICY (repo-consistent, mirrors lifecycle's "never throws into the
// loop"): every store operation is best-effort. Act persistence is observational;
// a failure to persist must NEVER corrupt or alter existing query semantics. All
// errors are swallowed (optionally surfaced to a debug channel) and the mirror
// disables itself for the rest of the query so it cannot half-write.
//
// EXACTLY-ONE guarantee: open() is idempotent per ActMirror instance — a second
// open is a no-op. record()/close() are no-ops before open or after close, so
// observer callbacks, retries, and multiple engine steps within one query can
// never create a duplicate Act or double-close.

import { ActStore, ActStaleError } from "./store.ts";
import { advanceExecution } from "./execution.ts";
import type { AttemptResult, ExecutionAuthority, ExecutionTransition } from "./execution.ts";
import type { Act, ActOutcome } from "./types.ts";

/** The runtime outcome vocabulary the engine emits (superset of ActOutcome). */
export type RuntimeOutcome = "VERIFIED" | "FAILED" | "BLOCKED" | "INCONCLUSIVE";

/**
 * Map the engine's EpisodeOutcomeStatus to an Act close.
 *   VERIFIED    → verified  (ONLY if evidence is present; else INCONCLUSIVE —
 *                 never fabricates evidence and never crashes the mirror).
 *   FAILED      → failed
 *   BLOCKED     → failed    (terminal non-success at the Act lifecycle level)
 *   INCONCLUSIVE→ inconclusive-close (status failed, outcome INCONCLUSIVE).
 *
 * Retained from M2 for the finally-block fail-safe path (interruption/throw),
 * where no gate decision exists. The AUTHORITATIVE completion path uses
 * closeFromGate() below.
 */
export function mapRuntimeOutcome(
	outcome: RuntimeOutcome,
	evidence: string[],
): { outcome: ActOutcome; evidence: string[] } {
	if (outcome === "VERIFIED") {
		return evidence.length > 0
			? { outcome: "VERIFIED", evidence }
			: { outcome: "INCONCLUSIVE", evidence: [] };
	}
	if (outcome === "FAILED" || outcome === "BLOCKED") {
		return { outcome: "FAILED", evidence: [] };
	}
	return { outcome: "INCONCLUSIVE", evidence: [] };
}

/**
 * The evidence the completion gate carries on a `complete` decision. This is the
 * REAL, existing runtime evidence mechanism (mutations / claim-check results /
 * verification checks). M3 derives Act evidence strings from it — never a
 * fabricated placeholder.
 */
export interface GateEvidence {
	/** Whether the gate had complete evidence to evaluate. */
	evidenceComplete?: boolean;
	mutations?: unknown[];
	tests?: { name?: string; status: string; required?: boolean }[];
	/** True for a pure conversational turn (gate verified with nothing to prove). */
	conversational?: boolean;
	/** Real tool-execution count observed during the run (honest evidence of work). */
	toolCallCount?: number;
}

/**
 * Derive HONEST evidence strings from the gate's real CompletionEvidence.
 * Returns [] when there is genuinely nothing verifiable, so the M1 invariant
 * (VERIFIED ⇒ evidence) still forbids minting a verified Act from nothing.
 */
export function deriveGateEvidence(ev: GateEvidence): string[] {
	const out: string[] = [];
	if (ev.conversational) {
		// A conversational turn is verified by the gate with no work to prove. This
		// is a truthful classification of WHY it is complete, not a fake proof.
		out.push("conversational-turn: no work claimed, nothing to verify");
		return out;
	}
	const mut = ev.mutations?.length ?? 0;
	if (mut > 0) out.push(`mutations: ${mut}`);
	const calls = ev.toolCallCount ?? 0;
	if (calls > 0) out.push(`tool-calls: ${calls}`);
	const passed = (ev.tests ?? []).filter((t) => t.status === "passed").length;
	if (passed > 0) out.push(`checks-passed: ${passed}`);
	return out;
}

/**
 * Resolve the AUTHORITATIVE Act close from a completion-gate decision.
 *
 * The gate (not the model's prose, not a DONE sentinel) is the authority. M3
 * rule:
 *   - gate VERIFIED with derivable evidence → Act verified (evidence = derived).
 *   - gate VERIFIED but NO derivable evidence → Act INCONCLUSIVE (M1 forbids a
 *     verified Act without evidence; we never fabricate it).
 *   - gate INCONCLUSIVE → Act INCONCLUSIVE (status failed, outcome INCONCLUSIVE).
 *   - gate FAILED / BLOCKED → Act FAILED.
 */
export function closeFromGateOutcome(
	outcome: RuntimeOutcome,
	gateEvidence: GateEvidence,
): { outcome: ActOutcome; evidence: string[] } {
	if (outcome === "VERIFIED") {
		const evidence = deriveGateEvidence(gateEvidence);
		return evidence.length > 0
			? { outcome: "VERIFIED", evidence }
			: { outcome: "INCONCLUSIVE", evidence: [] };
	}
	if (outcome === "FAILED" || outcome === "BLOCKED") {
		return { outcome: "FAILED", evidence: [] };
	}
	return { outcome: "INCONCLUSIVE", evidence: [] };
}

export interface ActMirrorInit {
	cwd: string;
	sessionId: string;
	goal: string;
	home?: string;
	/** Optional debug sink for swallowed persistence errors. */
	onError?: (stage: string, error: unknown) => void;
}

/**
 * A per-query mirror. One instance ≙ one query lifecycle ≙ at most one Act.
 * All methods are best-effort and never throw.
 */
export class ActMirror {
	private store: ActStore;
	private actId: string | null = null;
	private closed = false;
	/** Disabled after any persistence error so it cannot half-write. */
	private live = true;

	constructor(private readonly init: ActMirrorInit) {
		this.store = new ActStore(init.cwd, init.home);
	}

	/** The opened Act id, or null if not opened / disabled. */
	get id(): string | null {
		return this.actId;
	}

	/**
	 * The current durable Act snapshot read from disk, or null when no Act was
	 * opened. Used by the M6 lifecycle seam to hand the reconciler the
	 * AUTHORITATIVE first-class Act (identity/status/outcome/evidence). Best-effort
	 * read; never throws.
	 */
	snapshot(): Act | null {
		if (this.actId === null) return null;
		try {
			return this.store.reopen(this.actId);
		} catch {
			return null;
		}
	}

	private fail(stage: string, error: unknown): void {
		this.live = false;
		this.init.onError?.(stage, error);
	}

	/** Open the single Act for this query. Idempotent; best-effort. */
	open(): Act | null {
		if (!this.live || this.actId !== null) return null;
		try {
			const act = this.store.open({
				sessionId: this.init.sessionId,
				goal: this.init.goal,
			});
			this.actId = act.id;
			return act;
		} catch (error) {
			this.fail("open", error);
			return null;
		}
	}

	/** Record a progress event. No-op before open / after close / when disabled. */
	record(payload?: unknown): void {
		if (!this.live || this.actId === null || this.closed) return;
		try {
			this.store.record(this.actId, payload);
		} catch (error) {
			this.fail("record", error);
		}
	}

	/** Suspend (resumable boundary). No-op unless open+running. Best-effort. */
	suspend(reason?: string): void {
		if (!this.live || this.actId === null || this.closed) return;
		try {
			this.store.suspend(this.actId, reason);
		} catch (error) {
			this.fail("suspend", error);
		}
	}

	/**
	 * Close the Act mirroring the runtime's ALREADY-DECIDED outcome. Idempotent:
	 * a second close is a no-op (cannot rewrite history). Best-effort.
	 */
	close(outcome: RuntimeOutcome, evidence: string[] = []): void {
		if (!this.live || this.actId === null || this.closed) return;
		const mapped = mapRuntimeOutcome(outcome, evidence);
		try {
			this.store.close(this.actId, mapped);
			this.closed = true;
		} catch (error) {
			this.fail("close", error);
		}
	}

	/**
	 * Close from the AUTHORITATIVE completion-gate decision (M3). The gate
	 * outcome + its real CompletionEvidence determine the terminal Act state;
	 * evidence is derived honestly (never fabricated), so a gate VERIFIED with no
	 * derivable evidence closes INCONCLUSIVE rather than minting a fake verified
	 * Act. Idempotent + best-effort like close().
	 */
	closeFromGate(outcome: RuntimeOutcome, gateEvidence: GateEvidence): void {
		if (!this.live || this.actId === null || this.closed) return;
		const mapped = closeFromGateOutcome(outcome, gateEvidence);
		try {
			this.store.close(this.actId, mapped);
			this.closed = true;
		} catch (error) {
			this.fail("closeFromGate", error);
		}
	}

	/** Close as failed (query threw / definitive runtime failure). Best-effort. */
	fail_(reason?: string): void {
		this.close("FAILED", []);
		void reason;
	}

	/**
	 * V1.1: expose this Act as the live ExecutionAuthority the engine routes every
	 * no-tool Attempt termination through. baseVersion() = current committed Act
	 * cursor; advance() reads the current Act, calls advanceExecution, and COMMITS
	 * the resulting transition durably with stale-writer protection
	 * (expectedCursor = the Attempt's baseVersion). This makes the durable Act the
	 * authoritative lifecycle truth — the engine obeys the returned transition.
	 *
	 * Concurrency invariant (local V1.1): one runQuery drives one Act in one
	 * process, so there is a single in-process writer per Act. expectedCursor
	 * guards the in-process stale-Attempt case (an old Attempt returning after a
	 * newer commit). This is NOT distributed CAS and does not claim to be.
	 *
	 * Once advance() commits a terminal (close/suspend/cancel) transition, the
	 * mirror marks itself closed so the later closeFromGate() path is a NO-OP —
	 * there is exactly ONE lifecycle truth, never a duplicate/contradictory close.
	 * Best-effort: any store failure disables the mirror and falls back to the
	 * engine's inline behavior for the rest of the query (returns a safe
	 * continue/stale transition so the engine never crashes).
	 */
	authority(): ExecutionAuthority {
		return {
			baseVersion: (): number => {
				if (!this.live || this.actId === null) return 0;
				try {
					return this.store.reopen(this.actId).cursor;
				} catch (error) {
					this.fail("authority.baseVersion", error);
					return 0;
				}
			},
			advance: (result: AttemptResult): ExecutionTransition => {
				if (!this.live || this.actId === null || this.closed) {
					// No live Act to advance: behave as a benign continue so the engine's
					// obey-path keeps its legacy loop semantics.
					return { op: "continue", reason: result.kind };
				}
				let current: Act;
				try {
					current = this.store.reopen(this.actId);
				} catch (error) {
					this.fail("authority.reopen", error);
					return { op: "continue", reason: result.kind };
				}
				const transition = advanceExecution(
					{ status: current.status, version: current.cursor },
					result,
				);
				const expected = result.baseVersion;
				try {
					switch (transition.op) {
						case "continue":
							// A running Act records the continuation as a committed transition
							// (advances the version) with stale protection.
							if (current.status === "running")
								this.store.record(this.actId, { reason: transition.reason }, expected);
							break;
						case "suspend":
							this.store.suspend(this.actId, transition.detail, expected);
							this.closed = true; // nonterminal-but-parked: mirror must not close later
							break;
						case "cancel":
							this.store.cancel(this.actId, transition.detail, expected);
							this.closed = true;
							break;
						case "close":
							if (transition.status === "verified")
								this.store.close(this.actId, { outcome: "VERIFIED", evidence: transition.evidence }, expected);
							else this.store.close(this.actId, { outcome: "FAILED" }, expected);
							this.closed = true;
							break;
						case "stale":
							// Nothing committed; the caller re-derives from committed state.
							break;
					}
				} catch (error) {
					if (error instanceof ActStaleError) {
						// Another transition advanced the Execution under this Attempt.
						return { op: "stale" };
					}
					this.fail("authority.advance", error);
				}
				return transition;
			},
		};
	}
}
