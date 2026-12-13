/**
 * Full-screen insights panel renderer (settings/status/config/usage/stats).
 * Extracted verbatim from view.ts; behaviour unchanged. view.ts re-exports
 * renderInsightsPanel and the view types for API compatibility.
 */

import { DEFAULT_THRESHOLD_TOKENS } from "../agent/compaction.ts";
import { rankedModels } from "../session/activity.ts";
import { paint, paintBold } from "./shared/paint.ts";
import type { Theme } from "./shared/theme.ts";
import { wrapLine } from "./shared/wrap-line.ts";

export type InsightsTab = "settings" | "status" | "config" | "usage" | "stats";
export type InsightsRange = "all" | "7d" | "30d";

export interface InsightsPanelView {
	tab: InsightsTab;
	range: InsightsRange;
	statsView: "overview" | "models";
	focus: "tabs" | "content";
	copyNote: string;
	scroll?: number;
	/** Snapshot of the runtime facts the panel shows. */
	version: string;
	cwd: string;
	sessionId: string;
	model: string;
	provider: string;
	permissionMode: string;
	toolCount: number;
	commandCount: number;
	mcpConnected: number;
	mcpDeferred: number;
	mcpConnectedNames: string[];
	mcpDeferredNames: string[];
	diagnostics: string[];
	/** Session usage snapshot (input/output/cost/duration/code changes). */
	usage: {
		input: number;
		output: number;
		cacheHit: number;
		cacheMiss: number;
		turns: number;
		context?: number;
		costUsd: number;
		apiDurationMs: number;
		codeChanges: { files: number; added: number; removed: number };
	};
	/** Token activity snapshot (lifetime/streak/peak/daily). */
	activity: {
		lifetime: number;
		peak: number;
		streak: number;
		bestStreak: number;
		longestTaskMs: number;
		models?: Map<string, { turns: number; tokens: number }>;
		daily: Map<string, number>;
		dailyCost: Map<string, number>;
	};
	/** Session wall duration. */
	durationMs: number;
	durationTruncated: boolean;
	projectSessions: number;
	recentCost: { today: number; week: number; month: number };
	/** Bundled plan usage (spend cap) state. */
	planUsage:
		| { state: "loading" }
		| { state: "none" }
		| { state: "ready"; limit: number | null; usage: number | null };
}

export const INSIGHTS_TABS: InsightsTab[] = ["settings", "status", "config", "usage", "stats"];
export const INSIGHTS_RANGE_LABELS: Record<InsightsRange, string> = {
	all: "All time",
	"7d": "Last 7 days",
	"30d": "Last 30 days",
};
export const INSIGHTS_RANGE_ORDER: InsightsRange[] = ["all", "7d", "30d"];
const INSIGHTS_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const INSIGHTS_DAY_MS = 86_400_000;

function insightsDateKey(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function insightsFilteredActivity(
	activity: InsightsPanelView["activity"],
	range: InsightsRange,
	now = new Date(),
): InsightsPanelView["activity"] {
	if (range === "all") return activity;
	const days = range === "7d" ? 7 : 30;
	const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1);
	const endKey = insightsDateKey(now);
	const daily = new Map(
		[...activity.daily].filter(([day]) => day >= insightsDateKey(start) && day <= endKey),
	);
	const values = [...daily.values()];
	return {
		daily,
		dailyCost: new Map(
			[...activity.dailyCost].filter(([day]) => day >= insightsDateKey(start) && day <= endKey),
		),
		lifetime: values.reduce((sum, n) => sum + n, 0),
		peak: Math.max(0, ...values),
		streak: activity.streak,
		bestStreak: activity.bestStreak,
		longestTaskMs: activity.longestTaskMs,
		models: activity.models,
	};
}

export function insightsCalendar(
	activity: InsightsPanelView["activity"],
	columns: number,
	now = new Date(),
): { header: string; rows: { label: string; cells: { ch: string; tier: 0 | 1 | 2 | 3 | 4 }[] }[] } {
	const weeks = Math.max(8, Math.min(53, Math.floor((columns - 7) / 2)));
	const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	const start = new Date(end);
	start.setDate(start.getDate() - start.getDay());
	start.setDate(start.getDate() - (weeks - 1) * 7);
	const peak = Math.max(1, activity.peak);
	const cell = (n: number): { ch: string; tier: 0 | 1 | 2 | 3 | 4 } =>
		n === 0
			? { ch: "·", tier: 0 }
			: n / peak < 0.25
				? { ch: "░", tier: 1 }
				: n / peak < 0.5
					? { ch: "▒", tier: 2 }
					: n / peak < 0.75
						? { ch: "▓", tier: 3 }
						: { ch: "█", tier: 4 };
	const labels = Array(weeks).fill("  ");
	let lastMonth = -1;
	for (let w = 0; w < weeks; w++) {
		const sunday = new Date(start.getTime() + w * 7 * INSIGHTS_DAY_MS);
		if (sunday.getMonth() !== lastMonth) {
			labels[w] = INSIGHTS_MONTHS[sunday.getMonth()]!.slice(0, 2);
			lastMonth = sunday.getMonth();
		}
	}
	const rows: { label: string; cells: { ch: string; tier: 0 | 1 | 2 | 3 | 4 }[] }[] = [];
	for (let d = 0; d < 7; d++) {
		const dayLabel = d === 1 ? "Mon" : d === 3 ? "Wed" : d === 5 ? "Fri" : "   ";
		const cells: { ch: string; tier: 0 | 1 | 2 | 3 | 4 }[] = [];
		for (let w = 0; w < weeks; w++) {
			const date = new Date(start.getTime() + (w * 7 + d) * INSIGHTS_DAY_MS);
			cells.push(
				date <= end
					? cell(activity.daily.get(insightsDateKey(date)) ?? 0)
					: { ch: " ", tier: 0 },
			);
		}
		rows.push({ label: `${dayLabel}   `, cells });
	}
	return { header: `      ${labels.join("")}`, rows };
}

const INSIGHTS_GRADIENT: Record<0 | 1 | 2 | 3 | 4, string> = {
	0: "rgb(72,88,110)",
	1: "rgb(86,150,214)",
	2: "rgb(120,196,168)",
	3: "rgb(232,186,74)",
	4: "rgb(237,120,50)",
};

function insightsKeyValue(label: string, value: string, color?: string): string {
	return `${label.padEnd(22)}${paint(value, color)}`;
}

function insightsRatioBar(
	a: number,
	b: number,
	colorA: string,
	colorB: string,
	width = 12,
): string {
	const total = a + b;
	const filled = total > 0 ? Math.max(0, Math.min(width, Math.round((a / total) * width))) : 0;
	return `${paint("▰".repeat(filled), colorA)}${paint("▱".repeat(width - filled), colorB)}`;
}

function insightsBarRow(
	label: string,
	a: number,
	b: number,
	formatA: string,
	formatB: string,
	colorA: string,
	colorB: string,
): string {
	return `${label.padEnd(22)}${insightsRatioBar(a, b, colorA, colorB)}  ${formatA} / ${formatB}`;
}

export function insightsCompactTokens(n: number): string {
	if (n >= 1_000_000_000)
		return `${(n / 1_000_000_000).toFixed(n >= 10_000_000_000 ? 0 : 1)}B`;
	if (n >= 1_000_000)
		return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 1)}M`;
	if (n >= 1_000)
		return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
	return String(n);
}

export function insightsFormatDuration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function insightsPeriodComparison(
	activity: InsightsPanelView["activity"],
	range: InsightsRange,
	now = new Date(),
): string {
	if (range === "all") return "Select a date range to compare periods";
	const days = range === "7d" ? 7 : 30;
	const currentStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1);
	const previousStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days * 2 + 1);
	const previousEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
	const currentEndKey = insightsDateKey(now);
	let current = 0;
	let previous = 0;
	for (const [day, tokens] of activity.daily) {
		if (day >= insightsDateKey(currentStart) && day <= currentEndKey) current += tokens;
		else if (day >= insightsDateKey(previousStart) && day <= insightsDateKey(previousEnd))
			previous += tokens;
	}
	if (previous === 0)
		return current === 0
			? "No activity in either period"
			: "No activity in the previous period";
	const delta = Math.round(((current - previous) / previous) * 100);
	return `${delta >= 0 ? "+" : ""}${delta}% vs previous ${days} days`;
}

const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

export function insightsRecentSparkline(
	daily: Map<string, number>,
	days = 7,
	now = new Date(),
): { spark: string; total: number } {
	const vals: number[] = [];
	for (let i = days - 1; i >= 0; i--) {
		const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
		vals.push(daily.get(insightsDateKey(d)) ?? 0);
	}
	const peak = Math.max(0, ...vals);
	const total = vals.reduce((sum, n) => sum + n, 0);
	if (peak === 0) return { spark: "·".repeat(days), total: 0 };
	const spark = vals
		.map((v) => {
			if (v <= 0) return "·";
			const idx = Math.min(SPARK_BLOCKS.length - 1, Math.floor((v / peak) * (SPARK_BLOCKS.length - 1)));
			return SPARK_BLOCKS[idx]!;
		})
		.join("");
	return { spark, total };
}

/** Render the full-screen insights panel (settings/status/config/usage/stats). */
export function renderInsightsPanel(
	p: InsightsPanelView,
	width: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
	out.push(paint("─".repeat(Math.max(20, Math.min(width - 2, 110))), theme.system));
	const tabLine = INSIGHTS_TABS.map((name) => {
		const title = `${name[0]!.toUpperCase()}${name.slice(1)}`;
		const isActive = name === p.tab;
		if (isActive) {
			const pill = p.focus === "tabs" ? `[ ● ${title} ]` : `  ● ${title}  `;
			return paintBold(pill, theme.header);
		}
		return paint(`  ${title}  `, theme.system);
	}).join(" ");
	out.push(tabLine);
	out.push("");
	const shown = insightsFilteredActivity(p.activity, p.range);
	const activeDays = [...shown.daily.values()].filter((n) => n > 0).length;
	const totalSessionTokens = p.usage.input + p.usage.output;
	if (p.tab === "settings") {
		out.push(insightsKeyValue("Auto-compact", "Enabled at 120K"));
		out.push(insightsKeyValue("Permission mode", p.permissionMode, theme.permission));
		out.push(insightsKeyValue("Tools", p.toolCount.toLocaleString()));
		out.push(insightsKeyValue("Commands", p.commandCount.toLocaleString()));
	} else if (p.tab === "status") {
		out.push(insightsKeyValue("Version", p.version, theme.header));
		out.push(insightsKeyValue("Session ID", p.sessionId));
		out.push(insightsKeyValue("Working directory", p.cwd));
		out.push(insightsKeyValue("Model", `${p.model} (${p.provider})`, theme.question));
		out.push(
			insightsKeyValue(
				"MCP servers",
				p.mcpConnected + p.mcpDeferred > 0
					? `${"▰".repeat(p.mcpConnected)}${"▱".repeat(p.mcpDeferred)} ${p.mcpConnected}/${p.mcpConnected + p.mcpDeferred} live${p.mcpConnected > 0 ? " ✦" : ""}`
					: "none configured",
				p.mcpConnected > 0 ? theme.toolOk : theme.system,
			),
		);
		for (const name of p.mcpConnectedNames) {
			out.push(paint(`  ▰ ${name}`, theme.toolOk));
		}
		for (const name of p.mcpDeferredNames) {
			out.push(paint(`  ▱ ${name} (deferred)`, theme.permission));
		}
		out.push(insightsKeyValue("Permission mode", p.permissionMode, theme.permission));
		out.push(insightsKeyValue("Tools / commands", `${p.toolCount} / ${p.commandCount}`));
		out.push(insightsKeyValue("Project sessions", String(p.projectSessions)));
		out.push(
			paint(
				`System diagnostics ${p.diagnostics.length > 0 ? `⚠ ${p.diagnostics.length} warning(s)` : "✓ OK"}`,
				p.diagnostics.length > 0 ? theme.toolError : theme.toolOk,
			),
		);
		for (const d of p.diagnostics) out.push(paint(`  ⚠ ${d}`, theme.toolError));
	} else if (p.tab === "config") {
		out.push(insightsKeyValue("Model", p.model, theme.question));
		out.push(insightsKeyValue("Provider", p.provider, theme.question));
		out.push(insightsKeyValue("Working directory", p.cwd));
		out.push(insightsKeyValue("Permission mode", p.permissionMode, theme.permission));
		out.push(insightsKeyValue("Theme", theme.name, theme.header));
		out.push(
			insightsKeyValue(
				"MCP servers",
				p.mcpConnected + p.mcpDeferred > 0
					? `${p.mcpConnected}/${p.mcpConnected + p.mcpDeferred} live`
					: "none configured",
				p.mcpConnected > 0 ? theme.toolOk : theme.system,
			),
		);
		out.push(insightsKeyValue("Context threshold", "120K"));
		out.push(insightsKeyValue("Tools / commands", `${p.toolCount} / ${p.commandCount}`));
		out.push(insightsKeyValue("Session ID", p.sessionId));
	} else if (p.tab === "usage") {
		const cacheTotal = p.usage.cacheHit + p.usage.cacheMiss;
		const cacheHitPct = cacheTotal > 0 ? Math.round((p.usage.cacheHit / cacheTotal) * 100) : null;
		const avgPerTurn = p.usage.turns > 0 ? Math.round(totalSessionTokens / p.usage.turns) : 0;
		const ctxPct = p.usage.context
			? Math.min(100, Math.round((p.usage.context / DEFAULT_THRESHOLD_TOKENS) * 100))
			: null;
		const ctxColor =
			ctxPct === null
				? theme.system
				: ctxPct >= 85
					? theme.toolError
					: ctxPct >= 65
						? theme.permission
						: theme.toolOk;

		out.push(paintBold("Session · metered snapshot", theme.header));
		out.push("");
		out.push(insightsKeyValue("Model / provider", `${p.model} (${p.provider})`, theme.question));
		if (p.usage.context) {
			const ctxBar = insightsRatioBar(
				p.usage.context,
				Math.max(0, DEFAULT_THRESHOLD_TOKENS - p.usage.context),
				ctxColor,
				theme.system,
				12,
			);
			out.push(
				`${"Context used (last)".padEnd(22)}${ctxBar}  ${paint(`${insightsCompactTokens(p.usage.context)} tokens`, ctxColor)} ${paint(`(${ctxPct}% of ${insightsCompactTokens(DEFAULT_THRESHOLD_TOKENS)} auto-compact threshold)`, theme.system)}`,
			);
		} else {
			out.push(insightsKeyValue("Context used (last)", "Not reported", theme.system));
		}
		out.push(
			insightsKeyValue(
				"Total cost",
				p.usage.costUsd > 0 ? `$${p.usage.costUsd.toFixed(4)}` : "Unavailable",
				p.usage.costUsd > 0 ? theme.header : theme.system,
			),
		);
		out.push(
			insightsKeyValue(
				"Total duration (API)",
				p.usage.apiDurationMs > 0 ? insightsFormatDuration(p.usage.apiDurationMs) : "Unavailable",
			),
		);
		out.push(
			insightsKeyValue(
				p.durationTruncated ? "Recent duration (wall)" : "Total duration (wall)",
				insightsFormatDuration(p.durationMs),
			),
		);
		out.push(
			insightsKeyValue(
				"Total code changes",
				p.usage.codeChanges.files > 0
					? `${p.usage.codeChanges.files} file${p.usage.codeChanges.files === 1 ? "" : "s"}, ${p.usage.codeChanges.added} +, ${p.usage.codeChanges.removed} -`
					: "No tracked changes",
				p.usage.codeChanges.files > 0 ? theme.toolOk : theme.system,
			),
		);
		out.push("");
		out.push(paintBold("Tokens & cache", theme.header));
		out.push(
			insightsKeyValue(
				"Total tokens",
				avgPerTurn > 0
					? `${insightsCompactTokens(totalSessionTokens)} · ${insightsCompactTokens(avgPerTurn)}/turn (${p.usage.turns.toLocaleString()} turns)`
					: insightsCompactTokens(totalSessionTokens),
				theme.header,
			),
		);
		out.push(insightsBarRow(
			"Input / output",
			p.usage.input,
			p.usage.output,
			insightsCompactTokens(p.usage.input),
			insightsCompactTokens(p.usage.output),
			theme.question,
			theme.header,
		));
		const cacheRow = insightsBarRow(
			"Cache read / write",
			p.usage.cacheHit,
			p.usage.cacheMiss,
			insightsCompactTokens(p.usage.cacheHit),
			insightsCompactTokens(p.usage.cacheMiss),
			theme.toolOk,
			theme.permission,
		);
		out.push(
			cacheHitPct !== null
				? `${cacheRow}  ${paint(`(${cacheHitPct}% hit)`, cacheHitPct >= 50 ? theme.toolOk : theme.system)}`
				: cacheRow,
		);
		out.push(insightsKeyValue("Turns", p.usage.turns.toLocaleString()));
		out.push("");
		out.push(paintBold("Plan usage", theme.header));
		if (p.planUsage.state === "loading") {
			out.push(paint("checking cap...", theme.system));
		} else if (p.planUsage.state === "none") {
			out.push(paint("BYO key: no vendor cap to report. Bundled pro/team plans show a live spend cap here.", theme.system));
		} else if (p.planUsage.usage !== null && p.planUsage.limit !== null) {
			out.push(insightsBarRow(
				"Spent / remaining",
				p.planUsage.usage,
				p.planUsage.limit - p.planUsage.usage,
				`$${p.planUsage.usage.toFixed(2)}`,
				`$${(p.planUsage.limit - p.planUsage.usage).toFixed(2)} left`,
				theme.permission,
				theme.toolOk,
			));
			out.push(
				insightsKeyValue(
					"Monthly cap",
					`$${p.planUsage.limit.toFixed(2)} (${p.planUsage.limit > 0 ? `${Math.round((p.planUsage.usage / p.planUsage.limit) * 100)}% used` : "zero cap"})`,
				),
			);
			const capLeft = Math.round(((p.planUsage.limit - p.planUsage.usage) / p.planUsage.limit) * 100);
			if (capLeft < 25) {
				out.push(
					paint(
						`⚠ Heads up: less than ${capLeft}% of your monthly cap left`,
						theme.toolError,
					),
				);
			}
		} else if (p.planUsage.usage !== null) {
			out.push(paint(`$${p.planUsage.usage.toFixed(2)} spent (uncapped key)`, theme.system));
		} else if (p.planUsage.limit !== null) {
			out.push(paint(`Cap $${p.planUsage.limit.toFixed(2)}/mo, live usage unavailable (offline?)`, theme.system));
		}
		out.push("");
		out.push(paintBold("Recent cost (all sessions)", theme.header));
		const weekTrend = insightsRecentSparkline(p.activity.daily, 7);
		out.push(
			`${"7-day token trend".padEnd(22)}${paint(weekTrend.spark, theme.header)}  ${paint(`${insightsCompactTokens(weekTrend.total)} tokens · ${p.activity.streak}d streak`, theme.system)}`,
		);
		out.push(insightsKeyValue("Today", `$${p.recentCost.today.toFixed(2)}`, p.recentCost.today > 0 ? theme.question : theme.system));
		out.push(insightsKeyValue("Last 7 days", `$${p.recentCost.week.toFixed(2)}`));
		out.push(insightsKeyValue("Last 30 days", `$${p.recentCost.month.toFixed(2)}`));
		const topModels = rankedModels(p.activity).slice(0, 3);
		if (topModels.length > 0) {
			const topTotal = topModels.reduce((sum, item) => sum + item.tokens, 0);
			out.push("");
			out.push(paintBold("Top models (all sessions)", theme.header));
			for (const item of topModels) {
				const bar = insightsRatioBar(item.tokens, Math.max(0, topTotal - item.tokens), theme.question, theme.system, 10);
				const shortName = item.model.length > 20 ? `${item.model.slice(0, 19)}…` : item.model;
				out.push(
					`${shortName.padEnd(22)}${bar}  ${insightsCompactTokens(item.tokens)} · ${item.turns} turns`,
				);
			}
		}
	} else {
		// stats tab
		out.push(
			paintBold(
				p.statsView === "overview" ? "[Overview]   Models" : " Overview   [Models]",
				theme.header,
			),
		);
		if (p.statsView === "overview") {
			out.push("");
			out.push(paint(`Token activity ${INSIGHTS_RANGE_LABELS[p.range]}`, theme.header));
			const cal = insightsCalendar(shown, width);
			out.push(paint(cal.header, theme.system));
			for (const row of cal.rows) {
				let line = row.label;
				for (const c of row.cells) {
					line += `${paint(c.ch, INSIGHTS_GRADIENT[c.tier])} `;
				}
				out.push(line);
			}
			out.push(
				paint(
					`Less · ${paint("░", INSIGHTS_GRADIENT[1])} ${paint("▒", INSIGHTS_GRADIENT[2])} ${paint("▓", INSIGHTS_GRADIENT[3])} ${paint("█", INSIGHTS_GRADIENT[4])} · More`,
					theme.system,
				),
			);
			out.push(
				paint(
					INSIGHTS_RANGE_ORDER.map((item) =>
						item === p.range ? `[${INSIGHTS_RANGE_LABELS[item]}]` : INSIGHTS_RANGE_LABELS[item],
					).join(" · "),
					theme.system,
				),
			);
			out.push(insightsKeyValue("Total tokens", insightsCompactTokens(shown.lifetime), theme.header));
			out.push(insightsKeyValue("Active days", String(activeDays), theme.toolOk));
			out.push(insightsKeyValue("Peak day", insightsCompactTokens(shown.peak), theme.permission));
			out.push(
				`${"Current / best streak".padEnd(22)}${paint(`${p.activity.streak}d`, theme.toolOk)} / ${paint(`${p.activity.bestStreak}d`, theme.permission)}`,
			);
			out.push(insightsKeyValue("Longest task", insightsFormatDuration(p.activity.longestTaskMs), theme.question));
			out.push(insightsKeyValue("Sessions", String(p.projectSessions), theme.question));
			out.push(insightsKeyValue("Longest session", insightsFormatDuration(p.activity.longestTaskMs), theme.question));
			const cmp = insightsPeriodComparison(p.activity, p.range);
			out.push(
				insightsKeyValue(
					"Comparison",
					cmp,
					cmp.startsWith("+") ? theme.toolOk : cmp.startsWith("-") ? theme.toolError : theme.system,
				),
			);
		} else {
			out.push("");
			out.push(insightsKeyValue("Current model", p.model, theme.question));
			const ranked = rankedModels(p.activity);
			out.push(insightsKeyValue("Favorite model", ranked.length ? `${ranked[0]!.model} · ${insightsCompactTokens(ranked[0]!.tokens)} measured tokens` : "No attributed model usage yet", ranked.length ? theme.toolOk : theme.system));
			for (const [index, item] of ranked.slice(0, 3).entries()) {
				out.push(insightsKeyValue(`  ${index + 1}. ${item.model}`, `${insightsCompactTokens(item.tokens)} tokens / ${item.turns} turns`));
			}
			out.push(insightsKeyValue("Session tokens", insightsCompactTokens(totalSessionTokens), theme.header));
			out.push(insightsBarRow(
				"Input / output",
				p.usage.input,
				p.usage.output,
				insightsCompactTokens(p.usage.input),
				insightsCompactTokens(p.usage.output),
				theme.question,
				theme.header,
			));
			out.push(paint("Model ranking uses only attributed metered turns; older sessions may be missing.", theme.system));
		}
	}
	out.push("");
	out.push(
		paint(
			`${p.focus === "tabs" ? "←/→/tab to switch · ↓ to return" : "↑ to tabs"}${
				p.tab === "stats" && p.focus === "content"
					? " · ←/→ overview/models · r cycle dates"
					: ""
			} · Esc to close · ctrl+s copy${p.copyNote ? ` · ${p.copyNote}` : ""}`,
			theme.system,
		),
	);
	return out.flatMap((line) => wrapLine(line, Math.max(1, width)));
}
