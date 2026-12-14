import { readFileSync } from "node:fs";
import type { LocalCommand } from "../types.ts";
import { readSession } from "../../session/store.ts";
import { loadUsage } from "../../session/usage.ts";
import { estimateTokens } from "../../agent/compaction.ts";
import { CACHE_BREAK_LEDGER } from "../../provider/cache-guard.ts";
import { formatCost, formatTokens } from "../../cost-router/pricing.ts";
import { baselineModelCost, COST_BASELINE_LABEL } from "../../cost-router/router.ts";
import { loadTokenActivity, recentCost } from "../../session/activity.ts";

/** Counterfactual comparison against the flagship baseline when the session
 *  spent less than the baseline would have cost for the same input/output tokens. */
export function formatBaselineSaving(
	actualCost: number,
	inputTokens: number,
	outputTokens: number,
): string | null {
	const baseline = baselineModelCost(inputTokens, outputTokens);
	if (baseline <= 0 || actualCost >= baseline) return null;
	const saved = baseline - Math.max(0, actualCost);
	const pct = Math.round((saved / baseline) * 100);
	if (pct <= 0) return null;
	return `  vs ${COST_BASELINE_LABEL}: ${formatCost(baseline)} (saved ${formatCost(saved)}, ${pct}%)`;
}

/** Per-model turn and token breakdown for multi-model (main + worker/advisor) sessions. */
export function formatModelBreakdown(
	modelTotals?: Record<string, { turns: number; tokens: number }>,
): string | null {
	if (!modelTotals) return null;
	const entries = Object.entries(modelTotals).filter(
		([, v]) => v.turns > 0 || v.tokens > 0,
	);
	if (entries.length === 0) return null;
	entries.sort((a, b) => b[1].tokens - a[1].tokens);
	const parts = entries.map(
		([model, v]) => `${model} (${v.turns}t, ${formatTokens(v.tokens)})`,
	);
	return `  models:      ${parts.join(" · ")}`;
}

/** Last-24h summary of the cache-break ledger, or null when there is nothing
 *  to report (no ledger, no recent entries, or an unreadable line). */
export function cacheBreakSummary(
	now = Date.now(),
	ledgerPath = CACHE_BREAK_LEDGER,
): string | null {
	let lines: string[];
	try {
		lines = readFileSync(ledgerPath, "utf8").trim().split("\n");
	} catch {
		return null;
	}
	const dayAgo = now - 24 * 60 * 60 * 1000;
	let count = 0;
	let lost = 0;
	let lastReason = "";
	for (const line of lines) {
		try {
			const e = JSON.parse(line) as {
				ts?: string;
				droppedTokens?: number;
				reason?: string;
			};
			const t = e.ts ? Date.parse(e.ts) : Number.NaN;
			if (!Number.isFinite(t) || t < dayAgo) continue;
			count++;
			lost += e.droppedTokens ?? 0;
			if (e.reason) lastReason = e.reason;
		} catch {
			// skip a corrupt line; the ledger is append-only best-effort
		}
	}
	if (count === 0) return null;
	return (
		`  cache breaks: ${count} in last 24h ` +
		`(~${lost.toLocaleString()} cached tokens dropped)` +
		(lastReason ? `\n    last cause: ${lastReason}` : "")
	);
}

export const costCommand: LocalCommand = {
	type: "local",
	name: "cost",
	description: "Show the session's token usage.",
	async execute(input, ctx) {
		const messages = readSession(ctx.sessionId, ctx.cwd);
		const byKind: Record<string, number> = {};
		for (const m of messages) byKind[m.type] = (byKind[m.type] ?? 0) + 1;
		const usage = loadUsage(ctx.cwd, ctx.sessionId);

		// Machine-readable for the desktop usage readout. Secret-free: counts
		// and dollar amounts only, from the same loadUsage this command prints.
		if (input.args[0]?.toLowerCase() === "json") {
			// Account-wide recent cost (every project/session), from the global
			// token-activity log, independent of this session.
			const activity = loadTokenActivity();
			const baselineCostUsd = baselineModelCost(usage.input, usage.output);
			return {
				content: JSON.stringify({
					// This session (meaningful only with --resume <id>).
					turns: usage.turns,
					input: usage.input,
					output: usage.output,
					costUsd: usage.costUsd,
					baselineCostUsd,
					modelTotals: usage.modelTotals ?? {},
					// Rolling totals across all projects.
					todayUsd: recentCost(activity, 1),
					last7Usd: recentCost(activity, 7),
					last30Usd: recentCost(activity, 30),
				}),
			};
		}

		const head = [
			"Nakata cost",
			`  messages:    ${messages.length} (user ${byKind.user ?? 0}, ` +
				`assistant ${byKind.assistant ?? 0}, tool ${byKind.tool_result ?? 0})`,
		];

		if (usage.turns > 0) {
			// Real metered usage (reported by the provider, accumulated per run).
			const total = usage.input + usage.output;
			head.push(
				`  model turns: ${usage.turns}`,
				`  tokens:      ${total.toLocaleString()} ` +
					`(in ${usage.input.toLocaleString()}, out ${usage.output.toLocaleString()})`,
				`  cost:        ${formatCost(usage.costUsd)}`,
			);
			const vsBaseline = formatBaselineSaving(
				usage.costUsd,
				usage.input,
				usage.output,
			);
			if (vsBaseline) head.push(vsBaseline);
			const breakdown = formatModelBreakdown(usage.modelTotals);
			if (breakdown) head.push(breakdown);
			// Today's cost from daily breakdown
			const today = new Date();
			const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
			const todayCost = usage.dailyCostUsd?.[dayKey] ?? 0;
			if (todayCost > 0) {
				head.push(`  today:       ${formatCost(todayCost)}`);
			}
			// 7-day global cost for context
			const activity = loadTokenActivity();
			const weekCost = recentCost(activity, 7);
			if (weekCost > 0) {
				head.push(`  7-day total: ${formatCost(weekCost)} (all projects)`);
			}
		} else {
			// No metered usage yet (e.g. a brand-new session), fall back to a size
			// estimate, clearly labelled.
			const est = estimateTokens(messages);
			head.push(
				`  est. tokens: ~${est.toLocaleString()} (estimate; no metered usage yet)`,
			);
		}
		const breaks = cacheBreakSummary();
		if (breaks) head.push(breaks);
		return { content: head.join("\n") };
	},
};
