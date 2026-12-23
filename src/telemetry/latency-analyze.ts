// Group raw latency markers into per-attempt stage decompositions and compute
// repeated-run distributions. MEASUREMENT ONLY — no behavior, no inference of
// absent stages (they are reported UNOBSERVABLE).

import type { LatencyMark, LatencyStage, LatencyMeta } from "./latency-probe.ts";

const ORDER: LatencyStage[] = [
	"dispatch_start",
	"request_sent",
	"stream_open",
	"first_event",
	"first_content",
	"stream_end",
];

export interface AttemptDecomp {
	meta: LatencyMeta;
	/** Absolute perf.now() per stage (undefined = not marked = UNOBSERVABLE). */
	at: Partial<Record<LatencyStage, number>>;
	/** Durations between consecutive OBSERVED stages, ms. Gaps across an
	 *  unobservable stage span the nearest observed neighbors and are flagged. */
	segments: Array<{ from: LatencyStage; to: LatencyStage; ms: number; spansUnobservable: boolean }>;
	/** dispatch_start -> first_content, the true "time to first token". */
	ttftMs: number | null;
	/** first_content -> stream_end (server-side generation for streaming). */
	genMs: number | null;
}

/** Keep concurrent streams separate. Older probes have no ID and are sequential. */
export function groupAttempts(marks: LatencyMark[]): AttemptDecomp[] {
	const attempts: AttemptDecomp[] = [];
	const active = new Map<string | undefined, AttemptDecomp>();
	for (const m of marks) {
		const id = m.meta?.requestId;
		if (m.stage === "dispatch_start") {
			const attempt: AttemptDecomp = { meta: { ...m.meta }, at: {}, segments: [], ttftMs: null, genMs: null };
			attempts.push(attempt);
			active.set(id, attempt);
		}
		const cur = active.get(id);
		if (!cur) continue;
		cur.at[m.stage] ??= m.at;
		if (m.meta) cur.meta = { ...cur.meta, ...m.meta };
		if (m.stage === "stream_end") active.delete(id);
	}
	for (const a of attempts) finalize(a);
	return attempts;
}

function finalize(a: AttemptDecomp): void {
	const present = ORDER.filter((s) => a.at[s] !== undefined);
	for (let i = 0; i + 1 < present.length; i++) {
		const from = present[i];
		const to = present[i + 1];
		const fromIdx = ORDER.indexOf(from);
		const toIdx = ORDER.indexOf(to);
		a.segments.push({
			from,
			to,
			ms: (a.at[to] as number) - (a.at[from] as number),
			spansUnobservable: toIdx - fromIdx > 1,
		});
	}
	const ds = a.at.dispatch_start;
	const fc = a.at.first_content;
	const se = a.at.stream_end;
	a.ttftMs = ds !== undefined && fc !== undefined ? fc - ds : null;
	a.genMs = fc !== undefined && se !== undefined ? se - fc : null;
}

export interface Dist {
	n: number;
	min: number;
	p50: number;
	p90: number;
	max: number;
	mean: number;
}

export function dist(values: number[]): Dist {
	const v = values.filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b);
	if (v.length === 0) return { n: 0, min: 0, p50: 0, p90: 0, max: 0, mean: 0 };
	const q = (p: number) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))];
	const mean = v.reduce((s, x) => s + x, 0) / v.length;
	return { n: v.length, min: v[0], p50: q(0.5), p90: q(0.9), max: v[v.length - 1], mean };
}

/** Which observed segment dominates, aggregated across attempts. Returns the
 *  segment label and its share of summed observed time. */
export function dominantSegment(attempts: AttemptDecomp[]): { label: string; ms: number; pct: number } {
	const totals = new Map<string, number>();
	let sum = 0;
	for (const a of attempts) {
		for (const seg of a.segments) {
			const label = `${seg.from}->${seg.to}${seg.spansUnobservable ? "*" : ""}`;
			totals.set(label, (totals.get(label) ?? 0) + seg.ms);
			sum += seg.ms;
		}
	}
	let best = { label: "none", ms: 0, pct: 0 };
	for (const [label, ms] of totals) {
		if (ms > best.ms) best = { label, ms, pct: sum > 0 ? (ms / sum) * 100 : 0 };
	}
	return best;
}
