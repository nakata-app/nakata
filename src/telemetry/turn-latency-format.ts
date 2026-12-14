// Rendering + necessity analysis for per-turn latency (MEASUREMENT ONLY).

import type { TurnLatency } from "./turn-latency.ts";

function ms(v: number): string {
	if (v < 0) return "   —";
	return `${(v / 1000).toFixed(1)}s`.padStart(6);
}

export interface NecessityFinding {
	/** Is the LAST turn a text-only turn (no tool call)? */
	lastTurnTextOnly: boolean;
	/** Wall-clock cost of that trailing text-only turn, if any (ms). */
	trailingTurnMs: number;
	/** Trailing turn cost as a fraction of total provider time. */
	trailingTurnPct: number;
	/** Human summary for the report. */
	note: string;
}

/** Decide whether the final turn is a pure trailing text turn (the candidate for
 *  elimination) and quantify its cost. This is DIAGNOSIS ONLY — it recommends an
 *  ablation, never a behavior change. */
export function analyzeNecessity(turns: TurnLatency[]): NecessityFinding {
	if (turns.length === 0) {
		return { lastTurnTextOnly: false, trailingTurnMs: 0, trailingTurnPct: 0, note: "no turns observed" };
	}
	const last = turns[turns.length - 1];
	const totalProvider = turns.reduce((s, t) => s + Math.max(0, t.totalMs), 0) || 1;
	const isTrailingText = last.kind === "text-only";
	const trailingMs = isTrailingText ? Math.max(0, last.totalMs) : 0;
	const pct = (trailingMs / totalProvider) * 100;
	const note = isTrailingText
		? `Final turn #${last.index} is TEXT-ONLY (no tool call), costing ${(trailingMs / 1000).toFixed(1)}s ` +
			`(${pct.toFixed(0)}% of provider time). CANDIDATE for elimination IFF an ablation proves the ` +
			`prior turn's execution evidence already establishes success. Do NOT shortcut without that proof.`
		: `Final turn #${last.index} did real work (kind=${last.kind}); no trailing-turn waste to eliminate.`;
	return { lastTurnTextOnly: isTrailingText, trailingTurnMs: trailingMs, trailingTurnPct: pct, note };
}

export function formatTurnLatency(turns: TurnLatency[]): string {
	const L: string[] = [];
	L.push("PER-TURN PROVIDER LATENCY");
	L.push("");
	L.push("  #   TTFT    gen   total   out   kind");
	for (const t of turns) {
		L.push(
			`  ${String(t.index).padStart(2)} ${ms(t.ttftMs)} ${ms(t.genMs)} ${ms(t.totalMs)} ` +
				`${String(t.outputTokens).padStart(5)}   ${t.kind}`,
		);
	}
	const totTtft = turns.reduce((s, t) => s + Math.max(0, t.ttftMs), 0);
	const totGen = turns.reduce((s, t) => s + Math.max(0, t.genMs), 0);
	const tot = totTtft + totGen || 1;
	L.push("");
	L.push(`  TTFT total       ${ms(totTtft)}  (${((totTtft / tot) * 100).toFixed(0)}%)`);
	L.push(`  Generation total ${ms(totGen)}  (${((totGen / tot) * 100).toFixed(0)}%)`);
	L.push("");
	L.push(
		totTtft >= totGen
			? "  DOMINANT: TTFT -> optimize provider/config/endpoint (prompt cache, streaming start, faster endpoint)."
			: "  DOMINANT: generation -> investigate prompt/context/output cost (shorter outputs, tighter context).",
	);
	const nf = analyzeNecessity(turns);
	L.push("");
	L.push(`  NECESSITY: ${nf.note}`);
	return L.join("\n");
}
