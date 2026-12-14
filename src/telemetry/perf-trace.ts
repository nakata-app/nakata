// Svelka per-run performance trace.
//
// A CLEAN, self-contained collector that answers the milestone question:
//   "Why can a simple Svelka task still take ~10 minutes despite existing
//    parallel tool execution?"
//
// Design constraints:
//  - Zero-cost when disabled. Enable with SVELKA_PERF=1 (or pass enabled:true).
//  - Derives every metric from the existing AgentEvent stream + performance.now(),
//    so it needs NO edits to engine.ts, query.ts, or any peer-owned dirty file.
//  - Tap the stream with `trace.wrap(events)` (a pass-through async generator)
//    OR feed events manually via `trace.observe(ev)`; both are equivalent.
//  - Read/edit/verification counts come from inspecting tool_call names, so the
//    collector stays decoupled from individual tool implementations.
//
// The collector never blocks, never awaits, never throws into the agent loop:
// observe() is a synchronous switch over event.type.

import type { PerfEventLike, PerfReport, PerfPhase } from "./perf-types.ts";

// Tool-name matching is case-insensitive: the registry registers PascalCase
// display names (Read, Edit, MultiEdit, Glob, LS, Grep, Write, NotebookEdit) and
// looks them up via toLowerCase(), so we normalize the same way. All set members
// below are lowercase; every lookup goes through norm().
//
// Only tools that return actual FILE CONTENT count as reads (for dup-read
// detection). Listings/searches (ls/glob/grep) are counted separately as search
// calls, not file reads, so filesRead stays a clean "content fetched" metric.
const READ_TOOLS = new Set(["read", "notebookrender", "notebook-render"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "write", "notebookedit", "notebook-edit"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "ls", "toolsearch", "tool-search"]);

function norm(name: string): string {
	return name.toLowerCase();
}
// Verification is inferred from bash/shell commands that run the repo's checks.
const VERIFY_HINTS = ["test", "typecheck", "tsc", "lint", "biome", "verify", "vitest", "bun run"];

export class PerfTrace {
	readonly enabled: boolean;
	private t0 = 0; // run start (performance.now)

	// Milestone timings (ms from run start; -1 = not yet observed).
	private firstToolAt = -1;
	private firstEditAt = -1;
	private functionalDoneAt = -1; // last edit/mutation completed
	private verifyDoneAt = -1; // last verification tool result
	private finalAt = -1; // 'done' event

	// Round-trip / tool counters.
	private roundTrips = 0; // provider turns (turn_started)
	private toolCalls = 0;
	private toolBatches = 0; // turns that issued >=1 tool call
	private parallelBatches = 0; // turns that issued >=2 concurrency-eligible reads
	private filesRead = 0;
	private duplicateReads = 0;
	private searchCalls = 0;
	private edits = 0;
	private verifyCalls = 0;
	private cacheHits = 0; // populated by P4 read cache, if present

	// Context growth (from usage events).
	private initialContext = 0;
	private peakContext = 0;
	private lastContext = 0;

	// Provider vs tool wall-time attribution.
	private providerMs = 0;
	private toolMs = 0;
	private verifyMs = 0;

	// Per-turn scratch state.
	private turnStartedAt = -1; // perf.now when current turn began
	private turnFirstToolAt = -1;
	private turnReadCount = 0;
	private readPaths = new Map<string, number>(); // path -> times read (dup detection)
	private pendingTools = new Map<string, { name: string; startedAt: number }>();

	constructor(enabled?: boolean) {
		this.enabled = enabled ?? process.env.SVELKA_PERF === "1";
	}

	// --- lifecycle -----------------------------------------------------------
	start(): void {
		if (!this.enabled) return;
		this.t0 = performance.now();
	}

	private now(): number {
		return performance.now() - this.t0;
	}

	// --- event ingestion -----------------------------------------------------
	observe(ev: PerfEventLike): void {
		if (!this.enabled) return;
		// Filled in below (small edits keep each turn reviewable).
		this.route(ev);
	}

	/** Pass-through wrapper: tap an AgentEvent stream without changing the loop. */
	async *wrap<T extends PerfEventLike>(src: AsyncIterable<T>): AsyncIterable<T> {
		if (!this.enabled) {
			yield* src;
			return;
		}
		this.start();
		for await (const ev of src) {
			this.observe(ev);
			yield ev;
		}
	}

	/** Explicit cache-hit signal from the P4 read cache (if wired). */
	noteCacheHit(): void {
		if (this.enabled) this.cacheHits++;
	}

	// --- routing -------------------------------------------------------------
	private route(ev: PerfEventLike): void {
		switch (ev.type) {
			case "turn_started":
				this.onTurnStart();
				break;
			case "tool_call":
				if (ev.toolCall) this.onToolCall(ev.toolCall);
				break;
			case "tool_result":
				if (ev.toolResult) this.onToolResult(ev.toolResult);
				break;
			case "turn_done":
				this.onTurnDone();
				break;
			case "usage":
			case "done":
				this.onUsage(ev);
				if (ev.type === "done") this.finalAt = this.now();
				break;
		}
	}

	private onTurnStart(): void {
		const t = this.now();
		// The prior turn's provider wait ends where its first tool started (or at
		// this turn boundary if the turn issued no tools). Attribute the gap since
		// the last turn boundary as provider time (model thinking + transport).
		if (this.turnStartedAt >= 0) {
			const wait = (this.turnFirstToolAt >= 0 ? this.turnFirstToolAt : t) - this.turnStartedAt;
			if (wait > 0) this.providerMs += wait;
		}
		this.roundTrips++;
		this.turnStartedAt = t;
		this.turnFirstToolAt = -1;
		this.turnReadCount = 0;
	}

	private onToolCall(call: { id?: string; name: string; input?: unknown }): void {
		const t = this.now();
		if (this.firstToolAt < 0) this.firstToolAt = t;
		if (this.turnFirstToolAt < 0) this.turnFirstToolAt = t;
		this.toolCalls++;

		const name = norm(call.name);
		if (READ_TOOLS.has(name)) {
			this.turnReadCount++;
			this.countRead(name, call.input);
		}
		// Searches/listings also count toward the parallel-batch heuristic: a turn
		// that fires several independent reads/greps at once is the healthy pattern.
		if (SEARCH_TOOLS.has(name)) {
			this.searchCalls++;
			this.turnReadCount++;
		}
		if (EDIT_TOOLS.has(name)) {
			this.edits++;
			if (this.firstEditAt < 0) this.firstEditAt = t;
		}
		if (this.isVerify(name, call.input)) this.verifyCalls++;

		const id = call.id ?? `${name}#${this.toolCalls}`;
		this.pendingTools.set(id, { name, startedAt: t });
		// (name already normalized above; pendingTools stores the normalized form so
		// onToolResult's EDIT/verify checks match consistently.)
	}

	private onToolResult(res: { toolCallId: string; content: string; isError?: boolean }): void {
		const t = this.now();
		const pending = this.pendingTools.get(res.toolCallId);
		if (pending) {
			const dur = t - pending.startedAt;
			if (dur > 0) {
				this.toolMs += dur;
				if (this.isVerify(pending.name)) this.verifyMs += dur;
			}
			if (EDIT_TOOLS.has(pending.name) && !res.isError) this.functionalDoneAt = t;
			if (this.isVerify(pending.name) && !res.isError) this.verifyDoneAt = t;
			this.pendingTools.delete(res.toolCallId);
		}
	}

	private onTurnDone(): void {
		if (this.turnReadCount >= 2) this.parallelBatches++;
		if (this.turnFirstToolAt >= 0) this.toolBatches++;
	}

	private onUsage(ev: PerfEventLike): void {
		const ctx = ev.contextTokens ?? ev.usage?.input;
		if (typeof ctx === "number" && ctx > 0) {
			if (this.initialContext === 0) this.initialContext = ctx;
			this.lastContext = ctx;
			if (ctx > this.peakContext) this.peakContext = ctx;
		}
	}

	private countRead(name: string, input: unknown): void {
		const path = this.extractPath(name, input);
		if (!path) {
			this.filesRead++;
			return;
		}
		const seen = this.readPaths.get(path) ?? 0;
		this.readPaths.set(path, seen + 1);
		if (seen > 0) this.duplicateReads++;
		else this.filesRead++;
	}

	private extractPath(name: string, input: unknown): string | null {
		if (!READ_TOOLS.has(name)) return null;
		if (input && typeof input === "object") {
			const rec = input as Record<string, unknown>;
			// The Read tool's arg is `file_path`; accept common aliases too.
			const p = rec.file_path ?? rec.path ?? rec.filePath ?? rec.file;
			if (typeof p === "string" && p.length > 0) return p;
		}
		return null;
	}

	private isVerify(name: string, input?: unknown): boolean {
		const n2 = norm(name);
		if (n2 !== "bash" && n2 !== "shell") return false;
		if (!input || typeof input !== "object") return false;
		const cmd = (input as Record<string, unknown>).command;
		if (typeof cmd !== "string") return false;
		const lc = cmd.toLowerCase();
		return VERIFY_HINTS.some((h) => lc.includes(h));
	}

	// --- report --------------------------------------------------------------
	report(): PerfReport {
		const totalMs = this.finalAt >= 0 ? this.finalAt : this.now();
		// Fold the trailing (final) turn's provider wait, which has no following
		// turn_started to close it.
		let providerMs = this.providerMs;
		if (this.turnStartedAt >= 0) {
			const end = this.turnFirstToolAt >= 0 ? this.turnFirstToolAt : totalMs;
			const wait = end - this.turnStartedAt;
			// Only add if this turn's provider wait was not already folded (it is
			// folded lazily at the NEXT turn_started; the last turn never gets one).
			if (wait > 0 && this.turnFirstToolAt < 0) providerMs += wait;
		}
		const otherMs = Math.max(0, totalMs - providerMs - this.toolMs);
		const func = this.functionalDoneAt >= 0 ? this.functionalDoneAt : -1;
		return {
			totalMs,
			providerMs,
			toolMs: this.toolMs,
			verifyMs: this.verifyMs,
			otherMs,
			timeToFirstToolMs: this.firstToolAt,
			timeToFirstEditMs: this.firstEditAt,
			functionalCompletionMs: func,
			verificationCompletionMs: this.verifyDoneAt,
			finalCompletionMs: totalMs,
			functionalToFinalMs: func >= 0 ? totalMs - func : -1,
			roundTrips: this.roundTrips,
			toolCalls: this.toolCalls,
			toolBatches: this.toolBatches,
			parallelBatches: this.parallelBatches,
			filesRead: this.filesRead,
			duplicateReads: this.duplicateReads,
			searchCalls: this.searchCalls,
			edits: this.edits,
			verifyCalls: this.verifyCalls,
			cacheHits: this.cacheHits,
			initialContext: this.initialContext,
			peakContext: this.peakContext,
			lastContext: this.lastContext,
		};
	}

	/** Wall-clock phases ranked by contribution (for bottleneck ranking). */
	phases(): PerfPhase[] {
		const r = this.report();
		const raw: Array<{ name: string; ms: number }> = [
			{ name: "Provider/model", ms: r.providerMs },
			{ name: "Tools", ms: r.toolMs - r.verifyMs },
			{ name: "Verification", ms: r.verifyMs },
			{ name: "Runtime/other", ms: r.otherMs },
		];
		const total = r.totalMs || 1;
		return raw
			.map((p) => ({ name: p.name, ms: Math.max(0, p.ms), pct: (Math.max(0, p.ms) / total) * 100 }))
			.sort((a, b) => b.ms - a.ms);
	}
}
