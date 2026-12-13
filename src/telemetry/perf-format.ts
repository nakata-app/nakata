// Human-readable rendering of a PerfReport in the milestone's PERFORMANCE
// format, plus a machine-comparable flat record for before/after diffing.

import type { PerfReport, PerfPhase } from "./perf-types.ts";

function ms(v: number): string {
	if (v < 0) return "     —";
	const s = v / 1000;
	if (s < 60) return `${s.toFixed(1)}s`.padStart(6);
	const m = Math.floor(s / 60);
	const rem = Math.round(s - m * 60);
	return `${m}m ${String(rem).padStart(2, "0")}s`.padStart(6);
}

function n(v: number): string {
	return String(v).padStart(6);
}

function k(tokens: number): string {
	if (tokens <= 0) return "     —";
	return `${(tokens / 1000).toFixed(0)}k`.padStart(6);
}

/** Render the milestone PERFORMANCE block. `phases` is optional (ranked). */
export function formatPerfReport(r: PerfReport, phases?: PerfPhase[]): string {
	const L: string[] = [];
	L.push("PERFORMANCE");
	L.push("");
	L.push(`Total                    ${ms(r.totalMs)}`);
	L.push("");
	L.push(`Provider/model           ${ms(r.providerMs)}`);
	L.push(`Tools                    ${ms(r.toolMs - r.verifyMs)}`);
	L.push(`Verification             ${ms(r.verifyMs)}`);
	L.push(`Runtime/other            ${ms(r.otherMs)}`);
	L.push("");
	L.push(`Time to first tool       ${ms(r.timeToFirstToolMs)}`);
	L.push(`Time to first edit       ${ms(r.timeToFirstEditMs)}`);
	L.push(`Functional completion    ${ms(r.functionalCompletionMs)}`);
	L.push(`Verification complete    ${ms(r.verificationCompletionMs)}`);
	L.push(`Final completion         ${ms(r.finalCompletionMs)}`);
	L.push(`Functional -> final      ${ms(r.functionalToFinalMs)}`);
	L.push("");
	L.push(`Model round-trips        ${n(r.roundTrips)}`);
	L.push(`Tool calls               ${n(r.toolCalls)}`);
	L.push(`Tool batches             ${n(r.toolBatches)}`);
	L.push(`Parallel batches         ${n(r.parallelBatches)}`);
	L.push(`Files read               ${n(r.filesRead)}`);
	L.push(`Duplicate reads          ${n(r.duplicateReads)}`);
	L.push(`Search calls             ${n(r.searchCalls)}`);
	L.push(`Edits                    ${n(r.edits)}`);
	L.push(`Verify calls             ${n(r.verifyCalls)}`);
	L.push(`Cache hits               ${n(r.cacheHits)}`);
	L.push("");
	L.push(`Initial context          ${k(r.initialContext)}`);
	L.push(`Peak context             ${k(r.peakContext)}`);
	if (phases && phases.length > 0) {
		L.push("");
		L.push("BOTTLENECK RANKING (by wall-clock)");
		for (const p of phases) {
			L.push(`  ${p.name.padEnd(20)} ${ms(p.ms)}  ${p.pct.toFixed(0).padStart(3)}%`);
		}
	}
	return L.join("\n");
}
