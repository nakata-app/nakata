import type { LocalCommand } from "../types.ts";
import { readSession } from "../../session/store.ts";
import { loadUsage } from "../../session/usage.ts";
import {
	estimateTokens,
	DEFAULT_THRESHOLD_TOKENS,
	messageTokens,
} from "../../agent/compaction.ts";
import type { ConversationMessage } from "../../types/core.ts";

/**
 * Token estimate split into context categories (context breakdown):
 * system (prompts/rules), conversation (user+assistant turns incl. thinking)
 * and tools (tool_result payloads). Sum equals the plain estimateTokens total.
 */
export function estimateTokensByCategory(
	messages: ConversationMessage[],
): { system: number; conversation: number; tools: number; total: number } {
	let system = 0;
	let conversation = 0;
	let tools = 0;
	for (const m of messages) {
		const t = messageTokens(m);
		if (m.type === "system") system += t;
		else if (m.type === "tool_result") tools += t;
		else conversation += t;
	}
	return {
		system,
		conversation,
		tools,
		total: system + conversation + tools,
	};
}
import { CACHE_BREAK_LEDGER } from "../../provider/cache-guard.ts";
import { readFileSync } from "node:fs";
import {
	resolveInstructionBudgetChars,
	getMemoryFiles,
} from "../../utils/instruction-files.ts";
import { statSync } from "node:fs";

/** Health score: 0-100, higher = healthier context. */
function healthScore(
	contextTokens: number,
	threshold: number,
	cacheHitRate: number,
	cacheBreaks: number,
): number {
	const occupancyRatio = Math.min(1, contextTokens / threshold);
	// Occupancy: 0% used = 100, 100% used = 0
	const occupancyScore = Math.round((1 - occupancyRatio) * 50);
	// Cache: 100% hit = 50, 0% hit = 0
	const cacheScore = Math.round(cacheHitRate * 30);
	// Cache breaks penalize: each break -2, min 0
	const breakPenalty = Math.min(20, cacheBreaks * 2);
	return Math.max(0, Math.min(100, occupancyScore + cacheScore - breakPenalty));
}

function healthLabel(score: number): string {
	if (score >= 80) return "HEALTHY";
	if (score >= 60) return "MODERATE";
	if (score >= 40) return "DEGRADED";
	return "CRITICAL";
}

function healthIcon(score: number): string {
	if (score >= 80) return "✓";
	if (score >= 60) return "●";
	if (score >= 40) return "⚠";
	return "✗";
}

function bar(pct: number, width = 20): string {
	const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
	return `${"█".repeat(filled)}${"·".repeat(width - filled)}`;
}

/** Count cache breaks in last 24h from ledger. */
function countCacheBreaks(now = Date.now()): { count: number; lost: number } {
	let lines: string[];
	try {
		lines = readFileSync(CACHE_BREAK_LEDGER, "utf8").trim().split("\n");
	} catch {
		return { count: 0, lost: 0 };
	}
	const dayAgo = now - 24 * 60 * 60 * 1000;
	let count = 0;
	let lost = 0;
	for (const line of lines) {
		try {
			const e = JSON.parse(line) as { ts?: string; droppedTokens?: number };
			const t = e.ts ? Date.parse(e.ts) : Number.NaN;
			if (!Number.isFinite(t) || t < dayAgo) continue;
			count++;
			lost += e.droppedTokens ?? 0;
		} catch {
			/* skip corrupt line */
		}
	}
	return { count, lost };
}

/** Instruction budget usage: chars loaded vs budget. */
async function instructionBudgetUsage(): Promise<{
	budget: number;
	loaded: number;
	truncated: boolean;
}> {
	const budget = resolveInstructionBudgetChars();
	let loaded = 0;
	try {
		const files = await getMemoryFiles(process.cwd());
		const seen = new Set<string>();
		for (const f of files) {
			try {
				if (statSync(f.path).size > 1_000_000) continue;
				const content = readFileSync(f.path, "utf8").trim();
				if (!content || seen.has(content)) continue;
				seen.add(content);
				loaded += content.length;
			} catch {
				/* skip */
			}
		}
	} catch {
		/* skip */
	}
	return {
		budget,
		loaded,
		truncated: loaded > budget,
	};
}

export const ctxCommand: LocalCommand = {
	type: "local",
	name: "ctx",
	description:
		"Context health monitor: occupancy, cache, instruction budget, compaction risk.",
	async execute(_input, ctx) {
		const messages = readSession(ctx.sessionId, ctx.cwd);
		const usage = loadUsage(ctx.cwd, ctx.sessionId);

		// Machine-readable mode: category breakdown + totals as JSON (the
		// desktop app reads this with `-p "/ctx --json"` to draw the meter).
		if (_input.args.includes("--json")) {
			const categories = estimateTokensByCategory(messages);
			const realContext = usage.context;
			const contextTokens = realContext > 0 ? realContext : categories.total;
			const threshold = DEFAULT_THRESHOLD_TOKENS;
			return {
				content: JSON.stringify({
					total: contextTokens,
					threshold,
					pct: Math.min(100, Math.round((contextTokens / threshold) * 100)),
					source: realContext > 0 ? "real" : "estimate",
					categories,
				}),
			};
		}

		// Context tokens: prefer real reported count, fall back to estimate
		const realContext = usage.context;
		const estimated = estimateTokens(messages);
		const contextTokens = realContext > 0 ? realContext : estimated;
		const source = realContext > 0 ? "real" : "estimate";

		const threshold = DEFAULT_THRESHOLD_TOKENS;
		const occupancyPct = Math.min(
			100,
			Math.round((contextTokens / threshold) * 100),
		);
		const leftTokens = Math.max(0, threshold - contextTokens);
		const leftPct = Math.max(0, 100 - occupancyPct);

		// Cache stats
		const cacheTotal = usage.cacheHit + usage.cacheMiss;
		const cacheHitRate = cacheTotal > 0 ? usage.cacheHit / cacheTotal : 0;
		const cacheHitPct = Math.round(cacheHitRate * 100);

		// Cache breaks (last 24h)
		const breaks = countCacheBreaks();

		// Instruction budget
		const instr = await instructionBudgetUsage();
		const instrPct = Math.min(
			100,
			Math.round((instr.loaded / instr.budget) * 100),
		);

		// Health score
		const score = healthScore(
			contextTokens,
			threshold,
			cacheHitRate,
			breaks.count,
		);
		const label = healthLabel(score);
		const icon = healthIcon(score);

		// Compaction risk
		const compactRisk =
			occupancyPct >= 90
				? "IMMINENT"
				: occupancyPct >= 75
					? "HIGH"
					: occupancyPct >= 50
						? "MODERATE"
						: "LOW";

		const lines = [
			`Context Health  ${icon} ${score}/100 ${label}`,
			"",
			`  Context window`,
			`    occupancy:  ${bar(occupancyPct)} ${occupancyPct}%`,
			`    tokens:     ${contextTokens.toLocaleString()} / ${threshold.toLocaleString()}`,
			`    remaining:  ${leftTokens.toLocaleString()} (${leftPct}%)`,
			`    source:     ${source}${realContext > 0 ? "" : " (~2.5 chars/token)"}`,
			`    compaction:  ${compactRisk}`,
			"",
			`  Cache`,
			`    hit rate:   ${bar(cacheHitPct)} ${cacheHitPct}%`,
			`    hits:       ${usage.cacheHit.toLocaleString()}`,
			`    misses:     ${usage.cacheMiss.toLocaleString()}`,
		];

		if (breaks.count > 0) {
			lines.push(
				`    breaks:     ${breaks.count} in 24h (~${breaks.lost.toLocaleString()} tokens dropped)`,
			);
		}

		lines.push(
			"",
			`  Instruction budget`,
			`    usage:      ${bar(instrPct)} ${instrPct}%`,
			`    chars:      ${instr.loaded.toLocaleString()} / ${instr.budget.toLocaleString()}`,
		);
		if (instr.truncated) {
			lines.push("    status:     ✗ TRUNCATED (some rules dropped)");
		} else {
			lines.push("    status:     ✓ all rules fit");
		}

		// Recommendations
		lines.push("", "Recommendations:");
		if (occupancyPct >= 75) {
			lines.push("  - Context near threshold, compaction likely soon");
		}
		if (cacheHitPct < 50 && cacheTotal > 10) {
			lines.push("  - Low cache hit rate, tool changes may be breaking cache");
		}
		if (breaks.count > 3) {
			lines.push(
				`  - ${breaks.count} cache breaks in 24h, check /budget for instruction stability`,
			);
		}
		if (instr.truncated) {
			lines.push(
				"  - Instruction budget exceeded, critical rules may be dropped",
			);
		}
		if (
			occupancyPct < 75 &&
			cacheHitPct >= 50 &&
			breaks.count <= 2 &&
			!instr.truncated
		) {
			lines.push("  - Context is healthy, no action needed");
		}

		return { content: lines.join("\n") };
	},
};
