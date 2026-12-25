// Per-turn provider-latency decomposition (MEASUREMENT ONLY).
//
// Answers the follow-up question strictly, per turn:
//   request start -> first byte/token      (TTFT)
//   first token   -> stream end            (generation)
//   total provider time
//   output token count / cached+prompt token metadata (if the provider reports it)
//   was the turn functionally necessary?   (did it mutate / call a tool, or was
//                                            it a pure trailing text turn?)
//
// Derivation is 100% from the existing AgentEvent stream + performance.now(),
// so it needs NO engine/query/provider edits. The engine emits, per turn:
//   turn_started (startedAt) -> [thinking|text|tool_call deltas] -> [usage] -> turn_done
// TTFT = turn_started -> FIRST content-bearing event of that turn.
//
// This module does NOT change behavior and does NOT implement any shortcut. It
// only classifies turns so an ablation can later decide whether a trailing
// text-only turn is safe to eliminate. Enable with SVELKA_PERF=1 (shared flag).

import type { PerfEventLike } from "./perf-types.ts";

export interface TurnLatency {
	index: number;
	/** ms from run start when this turn's provider call began. */
	startMs: number;
	/** ms: turn_started -> first content-bearing event (text/thinking/tool_call). */
	ttftMs: number;
	/** ms: first content event -> turn end (turn_done / next turn_started / done). */
	genMs: number;
	/** ms: total provider wall time for the turn (ttft + gen). */
	totalMs: number;
	/** Tokens reported by the provider for this turn (folded usage delta). */
	outputTokens: number;
	inputTokens: number;
	cachedTokens: number; // cacheHit if reported
	/** Did the turn call at least one tool (i.e. did real work)? */
	calledTool: boolean;
	/** Did the turn emit assistant text (a user-facing message)? */
	emittedText: boolean;
	/** Classification for the necessity ablation:
	 *  - "work": issued tool call(s) -> unquestionably necessary.
	 *  - "text+work": text AND tool call(s) -> necessary (interstitial + work).
	 *  - "text-only": emitted text, issued NO tool call -> CANDIDATE for the
	 *    "unnecessary trailing turn" investigation (only when it is the LAST turn).
	 *  - "empty": neither text nor tool (rare; e.g. pure usage/thinking). */
	kind: "work" | "text+work" | "text-only" | "empty";
}

export class TurnLatencyTrace {
	readonly enabled: boolean;
	private t0 = 0;
	private turns: TurnLatency[] = [];
	private cur: TurnLatency | null = null;
	private curUsageBaseIn = 0;
	private curUsageBaseOut = 0;
	private curUsageBaseCached = 0;
	private runInput = 0;
	private runOutput = 0;
	private runCached = 0;

	constructor(enabled?: boolean) {
		this.enabled = enabled ?? process.env.SVELKA_PERF === "1";
	}

	start(): void {
		if (this.enabled) this.t0 = performance.now();
	}

	private now(): number {
		return performance.now() - this.t0;
	}

	observe(ev: PerfEventLike): void {
		if (!this.enabled) return;
		switch (ev.type) {
			case "turn_started":
				this.closeTurn();
				this.openTurn();
				break;
			case "thinking":
			case "text":
				this.markFirstContent();
				if (ev.type === "text" && this.cur) this.cur.emittedText = true;
				break;
			case "tool_call":
				this.markFirstContent();
				if (this.cur) this.cur.calledTool = true;
				break;
			case "usage":
				this.foldUsage(ev);
				break;
			case "turn_done":
			case "done":
				this.foldUsage(ev);
				this.closeTurn();
				break;
		}
	}

	private openTurn(): void {
		this.cur = {
			index: this.turns.length,
			startMs: this.now(),
			ttftMs: -1,
			genMs: -1,
			totalMs: -1,
			outputTokens: 0,
			inputTokens: 0,
			cachedTokens: 0,
			calledTool: false,
			emittedText: false,
			kind: "empty",
		};
		this.curUsageBaseIn = this.runInput;
		this.curUsageBaseOut = this.runOutput;
		this.curUsageBaseCached = this.runCached;
	}

	private markFirstContent(): void {
		if (this.cur && this.cur.ttftMs < 0) {
			this.cur.ttftMs = this.now() - this.cur.startMs;
		}
	}

	private foldUsage(ev: PerfEventLike): void {
		const u = ev.usage;
		if (!u) return;
		// The engine folds usage cumulatively; capture per-turn deltas by diffing
		// against the run totals captured at turn open. Providers vary on whether
		// they emit per-turn or cumulative usage; we handle both by treating any
		// increase since turn open as this turn's contribution.
		if (typeof u.input === "number") this.runInput = Math.max(this.runInput, u.input);
		if (typeof u.output === "number") this.runOutput += Math.max(0, u.output);
		const cached = (u as { cacheHit?: number }).cacheHit;
		if (typeof cached === "number") this.runCached += Math.max(0, cached);
	}

	private closeTurn(): void {
		if (!this.cur) return;
		const t = this.cur;
		const end = this.now();
		if (t.ttftMs < 0) t.ttftMs = end - t.startMs; // no content ever arrived
		t.totalMs = end - t.startMs;
		t.genMs = Math.max(0, t.totalMs - t.ttftMs);
		t.outputTokens = Math.max(0, this.runOutput - this.curUsageBaseOut);
		t.inputTokens = Math.max(0, this.runInput - this.curUsageBaseIn);
		t.cachedTokens = Math.max(0, this.runCached - this.curUsageBaseCached);
		t.kind = t.calledTool
			? t.emittedText
				? "text+work"
				: "work"
			: t.emittedText
				? "text-only"
				: "empty";
		this.turns.push(t);
		this.cur = null;
	}

	/** All completed turns (call after the run ends). */
	all(): TurnLatency[] {
		if (this.cur) this.closeTurn();
		return this.turns;
	}
}
