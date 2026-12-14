import { stripVTControlCharacters } from "node:util";
import { DEFAULT_THRESHOLD_TOKENS } from "../agent/compaction.ts";
import { rankedModels } from "../session/activity.ts";
import {
	INSIGHTS_RANGE_LABELS,
	INSIGHTS_RANGE_ORDER,
	INSIGHTS_TABS,
	type InsightsPanelView,
	type InsightsTab,
	insightsCalendar,
	insightsCompactTokens,
	insightsFilteredActivity,
	insightsFormatDuration,
	insightsPeriodComparison,
	insightsRecentSparkline,
} from "../tui2/insights-panel.ts";
import { wrapLine } from "../tui2/shared/wrap-line.ts";
import type { InsightsPanelHitMap, InsightsPanelTabHit } from "../tui2/view-state.ts";
import {
	bgSgr,
	clipAnsi,
	composeSurfaceSpans,
	fitWidth,
	mixRgb,
	paintCardRow,
	paintFg,
	paintFgBold,
	paintSurfaceBand,
	parseRgb,
	type StyledSpan,
	visibleWidth,
} from "./ansi-compose.ts";
import type { Tui3Theme } from "./theme.ts";

function sanitizeText(raw: string | undefined): string {
	if (!raw) return "";
	return stripVTControlCharacters(raw).replace(/[\x00-\x1f\x7f]/g, " ");
}

function alignCols(left: string, right: string, width: number): string {
	const safeW = Math.max(1, width);
	if (!right) return fitWidth(left, safeW);
	const rw = visibleWidth(right);
	if (rw >= safeW - 2) return fitWidth(left, safeW);
	const maxLeft = Math.max(1, safeW - rw - 2);
	const clippedLeft = clipAnsi(left, maxLeft);
	const lw = visibleWidth(clippedLeft);
	const gap = Math.max(1, safeW - lw - rw);
	return `${clippedLeft}${" ".repeat(gap)}${right}`;
}

function formatTabTitle(tab: InsightsTab): string {
	return `${tab[0]!.toUpperCase()}${tab.slice(1)}`;
}

function renderTabPill(
	tab: InsightsTab,
	active: boolean,
	focusedTabs: boolean,
	compact: boolean,
	theme: Tui3Theme,
): string {
	const title = formatTabTitle(tab);
	const pad = compact ? "" : " ";
	if (active) {
		const fg = focusedTabs ? theme.accentPrimary : theme.textPrimary;
		const lead = focusedTabs ? "●" : "◦";
		return `${bgSgr(theme.elevatedBg)}${paintFgBold(`${pad}${lead} ${title}${pad}`, fg)}${bgSgr(theme.panelBg)}`;
	}
	return paintFg(`${pad}${title}${pad}`, theme.textMuted);
}

function renderMeterBar(
	a: number,
	b: number,
	colorA: string,
	colorB: string,
	width = 12,
): string {
	const total = a + b;
	const filled = total > 0 ? Math.max(0, Math.min(width, Math.round((a / total) * width))) : 0;
	return `${paintFg("━".repeat(filled), colorA)}${paintFg("─".repeat(width - filled), colorB)}`;
}

function renderRatioRow(
	label: string,
	labelWidth: number,
	a: number,
	b: number,
	formatA: string,
	formatB: string,
	colorA: string,
	colorB: string,
	colWidth: number,
	theme: Tui3Theme,
	suffix = "",
): string[] {
	const barWidth = colWidth >= 56 ? 12 : 8;
	const bar = renderMeterBar(a, b, colorA, colorB, barWidth);
	const head = `${paintFg(label.padEnd(labelWidth), theme.textMuted)}${bar}  ${paintFg(formatA, theme.textPrimary)} ${paintFg("/", theme.textDim)} ${paintFg(formatB, theme.textSecondary)}${suffix}`;
	return wrapLine(head, colWidth);
}

function renderKeyValueLines(
	label: string,
	labelWidth: number,
	value: string,
	colWidth: number,
	theme: Tui3Theme,
	valueColor = theme.textPrimary,
): string[] {
	const cleanVal = sanitizeText(value);
	const full = `${paintFg(label.padEnd(labelWidth), theme.textMuted)}${paintFg(cleanVal, valueColor)}`;
	if (visibleWidth(full) <= colWidth) return [full];
	const valBudget = Math.max(12, colWidth - labelWidth);
	const wrapped = wrapLine(paintFg(cleanVal, valueColor), valBudget);
	return wrapped.map((chunk, idx) =>
		idx === 0
			? `${paintFg(label.padEnd(labelWidth), theme.textMuted)}${chunk}`
			: `${" ".repeat(labelWidth)}${chunk}`,
	);
}

function sectionHeader(title: string, colWidth: number, theme: Tui3Theme, badge?: string): string {
	const left = `${paintFg("▎", theme.accentPrimary)} ${paintFgBold(title, theme.textPrimary)}`;
	return badge ? alignCols(left, paintFg(badge, theme.textMuted), colWidth) : clipAnsi(left, colWidth);
}

function renderKpiStrip(p: InsightsPanelView, innerW: number, theme: Tui3Theme): string[] {
	const totalTokens = p.usage.input + p.usage.output;
	const cacheTotal = p.usage.cacheHit + p.usage.cacheMiss;
	const cacheHitPct = cacheTotal > 0 ? Math.round((p.usage.cacheHit / cacheTotal) * 100) : null;
	const ctxPct = p.usage.context
		? Math.min(100, Math.round((p.usage.context / DEFAULT_THRESHOLD_TOKENS) * 100))
		: null;
	const ctxTone =
		ctxPct === null
			? theme.textMuted
			: ctxPct >= 85
				? theme.accentError
				: ctxPct >= 65
					? theme.accentWarning
					: theme.accentSuccess;
	const costText = p.usage.costUsd > 0 ? `$${p.usage.costUsd.toFixed(4)}` : "—";
	const tokText = `${insightsCompactTokens(totalTokens)} · ${p.usage.turns}t`;
	const cacheText =
		cacheHitPct !== null
			? `${cacheHitPct}% hit`
			: insightsFormatDuration(p.durationMs);
	const cacheLabel = cacheHitPct !== null ? "CACHE" : "WALL";
	const cacheTone =
		cacheHitPct !== null
			? cacheHitPct >= 50
				? theme.accentSuccess
				: theme.textSecondary
			: theme.textSecondary;

	const makeRow = (items: ReadonlyArray<{ k: string; v: string; fg: string }>): string => {
		const spans: StyledSpan[] = [{ text: " ", bg: theme.codeBg }];
		items.forEach((item, idx) => {
			if (idx > 0) spans.push({ text: "  ·  ", fg: theme.textDim, bg: theme.codeBg });
			spans.push({ text: `${item.k} `, fg: theme.textMuted, bg: theme.codeBg });
			spans.push({ text: item.v, fg: item.fg, bg: theme.codeBg, bold: true });
		});
		return composeSurfaceSpans(spans, theme.codeBg, innerW);
	};

	const kpis = [
		{ k: "CTX", v: ctxPct !== null ? `${ctxPct}%` : "—", fg: ctxTone },
		{ k: "COST", v: costText, fg: p.usage.costUsd > 0 ? theme.accentPrimary : theme.textMuted },
		{ k: "TOKENS", v: tokText, fg: theme.textPrimary },
		{ k: cacheLabel, v: cacheText, fg: cacheTone },
	];

	if (innerW >= 58) {
		return [makeRow(kpis)];
	}
	return [makeRow(kpis.slice(0, 2)), makeRow(kpis.slice(2))];
}

function buildUsageSessionColumn(
	p: InsightsPanelView,
	colW: number,
	theme: Tui3Theme,
): string[] {
	const out: string[] = [];
	const labelW = colW >= 46 ? 20 : 15;
	const totalSessionTokens = p.usage.input + p.usage.output;
	const cacheTotal = p.usage.cacheHit + p.usage.cacheMiss;
	const cacheHitPct = cacheTotal > 0 ? Math.round((p.usage.cacheHit / cacheTotal) * 100) : null;
	const avgPerTurn = p.usage.turns > 0 ? Math.round(totalSessionTokens / p.usage.turns) : 0;
	const ctxPct = p.usage.context
		? Math.min(100, Math.round((p.usage.context / DEFAULT_THRESHOLD_TOKENS) * 100))
		: null;
	const ctxColor =
		ctxPct === null
			? theme.textMuted
			: ctxPct >= 85
				? theme.accentError
				: ctxPct >= 65
					? theme.accentWarning
					: theme.accentSuccess;

	out.push(sectionHeader("Session · metered snapshot", colW, theme));
	out.push(...renderKeyValueLines("Model / provider", labelW, `${p.model} (${p.provider})`, colW, theme, theme.accentSecondary));
	if (p.usage.context) {
		const bar = renderMeterBar(
			p.usage.context,
			Math.max(0, DEFAULT_THRESHOLD_TOKENS - p.usage.context),
			ctxColor,
			theme.hairline,
			colW >= 56 ? 12 : 8,
		);
		const ctxDesc = `${paintFg("Context (last)".padEnd(labelW), theme.textMuted)}${bar}  ${paintFg(insightsCompactTokens(p.usage.context), ctxColor)} ${paintFg(`(${ctxPct}% of ${insightsCompactTokens(DEFAULT_THRESHOLD_TOKENS)})`, theme.textMuted)}`;
		out.push(...wrapLine(ctxDesc, colW));
	} else {
		out.push(...renderKeyValueLines("Context (last)", labelW, "Not reported", colW, theme, theme.textMuted));
	}
	out.push(
		...renderKeyValueLines(
			"Total cost",
			labelW,
			p.usage.costUsd > 0 ? `$${p.usage.costUsd.toFixed(4)}` : "Unavailable",
			colW,
			theme,
			p.usage.costUsd > 0 ? theme.accentPrimary : theme.textMuted,
		),
	);
	out.push(
		...renderKeyValueLines(
			"API duration",
			labelW,
			p.usage.apiDurationMs > 0 ? insightsFormatDuration(p.usage.apiDurationMs) : "Unavailable",
			colW,
			theme,
			p.usage.apiDurationMs > 0 ? theme.textPrimary : theme.textMuted,
		),
	);
	out.push(
		...renderKeyValueLines(
			p.durationTruncated ? "Recent duration" : "Wall duration",
			labelW,
			insightsFormatDuration(p.durationMs),
			colW,
			theme,
			theme.textSecondary,
		),
	);
	if (p.usage.codeChanges.files > 0) {
		const cc = `${paintFg("Code changes".padEnd(labelW), theme.textMuted)}${paintFg(`${p.usage.codeChanges.files} file${p.usage.codeChanges.files === 1 ? "" : "s"}, `, theme.textPrimary)}${paintFgBold(`+${p.usage.codeChanges.added}`, theme.diffAddSign)} ${paintFgBold(`-${p.usage.codeChanges.removed}`, theme.diffDelSign)}`;
		out.push(...wrapLine(cc, colW));
	} else {
		out.push(...renderKeyValueLines("Code changes", labelW, "No tracked changes", colW, theme, theme.textMuted));
	}

	out.push("");
	out.push(sectionHeader("Tokens & cache", colW, theme));
	out.push(
		...renderKeyValueLines(
			"Total tokens",
			labelW,
			avgPerTurn > 0
				? `${insightsCompactTokens(totalSessionTokens)} · ${insightsCompactTokens(avgPerTurn)}/turn (${p.usage.turns.toLocaleString()} turns)`
				: insightsCompactTokens(totalSessionTokens),
			colW,
			theme,
			theme.accentPrimary,
		),
	);
	out.push(
		...renderRatioRow(
			"Input / output",
			labelW,
			p.usage.input,
			p.usage.output,
			insightsCompactTokens(p.usage.input),
			insightsCompactTokens(p.usage.output),
			theme.accentSecondary,
			theme.accentPrimary,
			colW,
			theme,
		),
	);
	out.push(
		...renderRatioRow(
			"Cache read / write",
			labelW,
			p.usage.cacheHit,
			p.usage.cacheMiss,
			insightsCompactTokens(p.usage.cacheHit),
			insightsCompactTokens(p.usage.cacheMiss),
			theme.accentSuccess,
			theme.accentWarning,
			colW,
			theme,
			cacheHitPct !== null
				? ` ${paintFg(`(${cacheHitPct}% hit)`, cacheHitPct >= 50 ? theme.accentSuccess : theme.textMuted)}`
				: "",
		),
	);
	out.push(...renderKeyValueLines("Turns", labelW, p.usage.turns.toLocaleString(), colW, theme));
	return out;
}

function buildUsageHistoryColumn(
	p: InsightsPanelView,
	colW: number,
	theme: Tui3Theme,
): string[] {
	const out: string[] = [];
	const labelW = colW >= 46 ? 19 : 15;

	out.push(sectionHeader("Plan usage", colW, theme));
	if (p.planUsage.state === "loading") {
		out.push(paintFg("checking cap...", theme.textMuted));
	} else if (p.planUsage.state === "none") {
		out.push(
			...wrapLine(
				paintFg(
					"BYO key: no vendor cap to report. Bundled pro/team plans show a live spend cap here.",
					theme.textMuted,
				),
				colW,
			),
		);
	} else if (p.planUsage.usage !== null && p.planUsage.limit !== null) {
		const remaining = Math.max(0, p.planUsage.limit - p.planUsage.usage);
		out.push(
			...renderRatioRow(
				"Spent / remaining",
				labelW,
				p.planUsage.usage,
				remaining,
				`$${p.planUsage.usage.toFixed(2)}`,
				`$${remaining.toFixed(2)} left`,
				theme.accentWarning,
				theme.accentSuccess,
				colW,
				theme,
			),
		);
		out.push(
			...renderKeyValueLines(
				"Monthly cap",
				labelW,
				`$${p.planUsage.limit.toFixed(2)} (${p.planUsage.limit > 0 ? `${Math.round((p.planUsage.usage / p.planUsage.limit) * 100)}% used` : "zero cap"})`,
				colW,
				theme,
			),
		);
		if (p.planUsage.limit > 0) {
			const capLeft = Math.round(((p.planUsage.limit - p.planUsage.usage) / p.planUsage.limit) * 100);
			if (capLeft < 25) {
				out.push(
					...wrapLine(
						paintFgBold(`⚠ Heads up: less than ${capLeft}% cap left`, theme.accentError),
						colW,
					),
				);
			}
		}
	} else if (p.planUsage.usage !== null) {
		out.push(...wrapLine(paintFg(`$${p.planUsage.usage.toFixed(2)} spent (uncapped key)`, theme.textMuted), colW));
	} else if (p.planUsage.limit !== null) {
		out.push(...wrapLine(paintFg(`Cap $${p.planUsage.limit.toFixed(2)}/mo, live usage unavailable (offline?)`, theme.textMuted), colW));
	}

	out.push("");
	out.push(sectionHeader("Recent cost (all sessions)", colW, theme));
	const weekTrend = insightsRecentSparkline(p.activity.daily, 7);
	const trendLine = `${paintFg("7-day token trend".padEnd(labelW), theme.textMuted)}${paintFg(weekTrend.spark, theme.accentPrimary)}  ${paintFg(`${insightsCompactTokens(weekTrend.total)} · ${p.activity.streak}d streak`, theme.textMuted)}`;
	out.push(...wrapLine(trendLine, colW));
	out.push(
		...renderKeyValueLines(
			"Today",
			labelW,
			`$${p.recentCost.today.toFixed(2)}`,
			colW,
			theme,
			p.recentCost.today > 0 ? theme.accentSecondary : theme.textMuted,
		),
	);
	out.push(...renderKeyValueLines("Last 7 days", labelW, `$${p.recentCost.week.toFixed(2)}`, colW, theme));
	out.push(...renderKeyValueLines("Last 30 days", labelW, `$${p.recentCost.month.toFixed(2)}`, colW, theme));

	const topModels = rankedModels(p.activity).slice(0, 3);
	if (topModels.length > 0) {
		const topTotal = topModels.reduce((sum, item) => sum + item.tokens, 0);
		out.push("");
		out.push(sectionHeader("Top models (all sessions)", colW, theme));
		for (const item of topModels) {
			const bar = renderMeterBar(
				item.tokens,
				Math.max(0, topTotal - item.tokens),
				theme.accentSecondary,
				theme.hairline,
				colW >= 48 ? 10 : 7,
			);
			const shortName = item.model.length > labelW - 2 ? `${item.model.slice(0, labelW - 3)}…` : item.model;
			const row = `${paintFg(shortName.padEnd(labelW), theme.textSecondary)}${bar}  ${paintFg(insightsCompactTokens(item.tokens), theme.textPrimary)} ${paintFg(`· ${item.turns} turns`, theme.textMuted)}`;
			out.push(...wrapLine(row, colW));
		}
	}

	return out;
}

function buildHeatmapGradient(theme: Tui3Theme): Record<0 | 1 | 2 | 3 | 4, string> {
	const panel = parseRgb(theme.panelBg);
	const sec = parseRgb(theme.accentSecondary);
	const tier1 = panel && sec ? mixRgb(panel, sec, 0.45) : theme.accentSecondary;
	return {
		0: theme.textDim,
		1: tier1,
		2: theme.accentSuccess,
		3: theme.accentWarning,
		4: theme.accentPrimary,
	};
}

function buildStatsBody(p: InsightsPanelView, innerW: number, theme: Tui3Theme): string[] {
	const out: string[] = [];
	const shown = insightsFilteredActivity(p.activity, p.range);
	const activeDays = [...shown.daily.values()].filter((n) => n > 0).length;
	const totalSessionTokens = p.usage.input + p.usage.output;
	const labelW = innerW >= 54 ? 22 : 16;

	const overviewPill =
		p.statsView === "overview"
			? `${bgSgr(theme.elevatedBg)}${paintFgBold(" ● Overview ", theme.accentPrimary)}${bgSgr(theme.panelBg)}`
			: paintFg("  Overview  ", theme.textMuted);
	const modelsPill =
		p.statsView === "models"
			? `${bgSgr(theme.elevatedBg)}${paintFgBold(" ● Models ", theme.accentPrimary)}${bgSgr(theme.panelBg)}`
			: paintFg("  Models  ", theme.textMuted);
	const rangeBadges = INSIGHTS_RANGE_ORDER.map((r) =>
		r === p.range
			? paintFgBold(`[${INSIGHTS_RANGE_LABELS[r]}]`, theme.accentSecondary)
			: paintFg(INSIGHTS_RANGE_LABELS[r], theme.textMuted),
	).join(paintFg(" · ", theme.textDim));
	out.push(alignCols(`${overviewPill} ${modelsPill}`, innerW >= 78 ? rangeBadges : "", innerW));
	if (innerW < 78) out.push(clipAnsi(rangeBadges, innerW));
	out.push("");

	if (p.statsView === "overview") {
		out.push(sectionHeader(`Token activity · ${INSIGHTS_RANGE_LABELS[p.range]}`, innerW, theme));
		const cal = insightsCalendar(shown, innerW);
		const gradient = buildHeatmapGradient(theme);
		out.push(paintFg(clipAnsi(cal.header, innerW), theme.textMuted));
		for (const row of cal.rows) {
			let line = paintFg(row.label, theme.textMuted);
			for (const c of row.cells) {
				line += `${paintFg(c.ch, gradient[c.tier])} `;
			}
			out.push(clipAnsi(line, innerW));
		}
		out.push(
			clipAnsi(
				`${paintFg("Less ", theme.textDim)}${paintFg("░", gradient[1])} ${paintFg("▒", gradient[2])} ${paintFg("▓", gradient[3])} ${paintFg("█", gradient[4])}${paintFg(" More", theme.textDim)}`,
				innerW,
			),
		);
		out.push("");
		out.push(...renderKeyValueLines("Total tokens", labelW, insightsCompactTokens(shown.lifetime), innerW, theme, theme.accentPrimary));
		out.push(...renderKeyValueLines("Active days", labelW, String(activeDays), innerW, theme, theme.accentSuccess));
		out.push(...renderKeyValueLines("Peak day", labelW, insightsCompactTokens(shown.peak), innerW, theme, theme.accentWarning));
		out.push(
			...wrapLine(
				`${paintFg("Current / best streak".padEnd(labelW), theme.textMuted)}${paintFg(`${p.activity.streak}d`, theme.accentSuccess)} ${paintFg("/", theme.textDim)} ${paintFg(`${p.activity.bestStreak}d`, theme.accentWarning)}`,
				innerW,
			),
		);
		out.push(...renderKeyValueLines("Longest task", labelW, insightsFormatDuration(p.activity.longestTaskMs), innerW, theme, theme.accentSecondary));
		out.push(...renderKeyValueLines("Sessions", labelW, String(p.projectSessions), innerW, theme, theme.accentSecondary));
		out.push(...renderKeyValueLines("Longest session", labelW, insightsFormatDuration(p.activity.longestTaskMs), innerW, theme, theme.accentSecondary));
		const cmp = insightsPeriodComparison(p.activity, p.range);
		out.push(
			...renderKeyValueLines(
				"Comparison",
				labelW,
				cmp,
				innerW,
				theme,
				cmp.startsWith("+") ? theme.accentSuccess : cmp.startsWith("-") ? theme.accentError : theme.textMuted,
			),
		);
		return out;
	}

	out.push(sectionHeader("Model breakdown", innerW, theme));
	out.push(...renderKeyValueLines("Current model", labelW, p.model, innerW, theme, theme.accentSecondary));
	const ranked = rankedModels(p.activity);
	out.push(
		...renderKeyValueLines(
			"Favorite model",
			labelW,
			ranked.length
				? `${ranked[0]!.model} · ${insightsCompactTokens(ranked[0]!.tokens)} measured tokens`
				: "No attributed model usage yet",
			innerW,
			theme,
			ranked.length ? theme.accentSuccess : theme.textMuted,
		),
	);
	const rankTotal = ranked.slice(0, 3).reduce((sum, item) => sum + item.tokens, 0);
	for (const [index, item] of ranked.slice(0, 3).entries()) {
		const bar = renderMeterBar(
			item.tokens,
			Math.max(0, rankTotal - item.tokens),
			theme.accentSecondary,
			theme.hairline,
			innerW >= 54 ? 10 : 7,
		);
		const tag = `  ${index + 1}. ${item.model}`;
		const shortTag = tag.length > labelW - 1 ? `${tag.slice(0, labelW - 2)}…` : tag;
		out.push(
			...wrapLine(
				`${paintFg(shortTag.padEnd(labelW), theme.textSecondary)}${bar}  ${paintFg(`${insightsCompactTokens(item.tokens)} tokens / ${item.turns} turns`, theme.textPrimary)}`,
				innerW,
			),
		);
	}
	out.push("");
	out.push(...renderKeyValueLines("Session tokens", labelW, insightsCompactTokens(totalSessionTokens), innerW, theme, theme.accentPrimary));
	out.push(
		...renderRatioRow(
			"Input / output",
			labelW,
			p.usage.input,
			p.usage.output,
			insightsCompactTokens(p.usage.input),
			insightsCompactTokens(p.usage.output),
			theme.accentSecondary,
			theme.accentPrimary,
			innerW,
			theme,
		),
	);
	out.push(
		...wrapLine(
			paintFg("Model ranking uses only attributed metered turns; older sessions may be missing.", theme.textMuted),
			innerW,
		),
	);
	return out;
}

function buildInsightsBody(p: InsightsPanelView, innerW: number, theme: Tui3Theme): string[] {
	const labelW = innerW >= 54 ? 22 : 16;
	if (p.tab === "usage") {
		const out: string[] = [...renderKpiStrip(p, innerW, theme), ""];
		if (innerW >= 82) {
			const leftW = Math.floor(innerW * 0.51);
			const rightW = Math.max(24, innerW - leftW - 3);
			const leftLines = buildUsageSessionColumn(p, leftW, theme);
			const rightLines = buildUsageHistoryColumn(p, rightW, theme);
			const rows = Math.max(leftLines.length, rightLines.length);
			const divider = ` ${paintFg("│", theme.hairline)} `;
			for (let r = 0; r < rows; r++) {
				out.push(`${fitWidth(leftLines[r] ?? "", leftW)}${divider}${fitWidth(rightLines[r] ?? "", rightW)}`);
			}
			return out;
		}
		out.push(...buildUsageSessionColumn(p, innerW, theme));
		out.push("");
		out.push(...buildUsageHistoryColumn(p, innerW, theme));
		return out;
	}

	if (p.tab === "stats") {
		return buildStatsBody(p, innerW, theme);
	}

	if (p.tab === "settings") {
		return [
			sectionHeader("Runtime settings", innerW, theme),
			...renderKeyValueLines("Auto-compact", labelW, `Enabled at ${insightsCompactTokens(DEFAULT_THRESHOLD_TOKENS)}`, innerW, theme, theme.accentSuccess),
			...renderKeyValueLines("Permission mode", labelW, p.permissionMode, innerW, theme, theme.accentWarning),
			...renderKeyValueLines("Tools", labelW, p.toolCount.toLocaleString(), innerW, theme),
			...renderKeyValueLines("Commands", labelW, p.commandCount.toLocaleString(), innerW, theme),
			...renderKeyValueLines("Theme", labelW, theme.label, innerW, theme, theme.accentPrimary),
		];
	}

	if (p.tab === "config") {
		return [
			sectionHeader("Active configuration", innerW, theme),
			...renderKeyValueLines("Model", labelW, p.model, innerW, theme, theme.accentSecondary),
			...renderKeyValueLines("Provider", labelW, p.provider, innerW, theme, theme.accentSecondary),
			...renderKeyValueLines("Working directory", labelW, p.cwd, innerW, theme),
			...renderKeyValueLines("Permission mode", labelW, p.permissionMode, innerW, theme, theme.accentWarning),
			...renderKeyValueLines("Theme", labelW, theme.name, innerW, theme, theme.accentPrimary),
			...renderKeyValueLines(
				"MCP servers",
				labelW,
				p.mcpConnected + p.mcpDeferred > 0
					? `${p.mcpConnected}/${p.mcpConnected + p.mcpDeferred} live`
					: "none configured",
				innerW,
				theme,
				p.mcpConnected > 0 ? theme.accentSuccess : theme.textMuted,
			),
			...renderKeyValueLines("Context threshold", labelW, insightsCompactTokens(DEFAULT_THRESHOLD_TOKENS), innerW, theme),
			...renderKeyValueLines("Tools / commands", labelW, `${p.toolCount} / ${p.commandCount}`, innerW, theme),
			...renderKeyValueLines("Session ID", labelW, p.sessionId, innerW, theme, theme.textSecondary),
		];
	}

	// status tab
	const out: string[] = [
		sectionHeader("Runtime status", innerW, theme),
		...renderKeyValueLines("Version", labelW, p.version, innerW, theme, theme.accentPrimary),
		...renderKeyValueLines("Session ID", labelW, p.sessionId, innerW, theme),
		...renderKeyValueLines("Working directory", labelW, p.cwd, innerW, theme),
		...renderKeyValueLines("Model", labelW, `${p.model} (${p.provider})`, innerW, theme, theme.accentSecondary),
		...renderKeyValueLines(
			"MCP servers",
			labelW,
			p.mcpConnected + p.mcpDeferred > 0
				? `${"●".repeat(Math.min(8, p.mcpConnected))}${"○".repeat(Math.min(8, p.mcpDeferred))} ${p.mcpConnected}/${p.mcpConnected + p.mcpDeferred} live`
				: "none configured",
			innerW,
			theme,
			p.mcpConnected > 0 ? theme.accentSuccess : theme.textMuted,
		),
	];
	for (const name of p.mcpConnectedNames) {
		out.push(...wrapLine(`  ${paintFg("●", theme.accentSuccess)} ${paintFg(sanitizeText(name), theme.textPrimary)}`, innerW));
	}
	for (const name of p.mcpDeferredNames) {
		out.push(...wrapLine(`  ${paintFg("○", theme.accentWarning)} ${paintFg(`${sanitizeText(name)} (deferred)`, theme.textMuted)}`, innerW));
	}
	out.push(...renderKeyValueLines("Permission mode", labelW, p.permissionMode, innerW, theme, theme.accentWarning));
	out.push(...renderKeyValueLines("Tools / commands", labelW, `${p.toolCount} / ${p.commandCount}`, innerW, theme));
	out.push(...renderKeyValueLines("Project sessions", labelW, String(p.projectSessions), innerW, theme));
	out.push("");
	out.push(
		sectionHeader(
			"System diagnostics",
			innerW,
			theme,
			p.diagnostics.length > 0 ? `⚠ ${p.diagnostics.length} warning(s)` : "✓ OK",
		),
	);
	if (p.diagnostics.length === 0) {
		out.push(paintFg("  ✓ Workspace & config layers healthy", theme.accentSuccess));
	} else {
		for (const d of p.diagnostics) {
			out.push(...wrapLine(`  ${paintFg("⚠", theme.accentError)} ${paintFg(sanitizeText(d), theme.accentError)}`, innerW));
		}
	}
	return out;
}

function panelDimensions(width: number, height: number): {
	safeW: number;
	safeH: number;
	innerW: number;
	bodyH: number;
	includeOuterCanvas: boolean;
} {
	const safeW = Math.max(20, Math.floor(width));
	const safeH = Math.max(8, Math.floor(height));
	const marginX = 2;
	const padOuter = Math.max(0, Math.min(marginX, Math.floor((safeW - 4) / 2)));
	const cardW = Math.max(1, safeW - padOuter * 2);
	const innerW = Math.max(1, cardW - 4);
	const includeOuterCanvas = safeH >= 10;
	const chromeRows = 6 + (includeOuterCanvas ? 2 : 0);
	const bodyH = Math.max(1, safeH - chromeRows);
	return { safeW, safeH, innerW, bodyH, includeOuterCanvas };
}

/** Compute 1-based screen coordinates for clickable tabs in the TUI3 Insights / Usage panel. */
export function insightsPanelTabHitMap(
	p: InsightsPanelView,
	width: number,
	height: number,
): InsightsPanelHitMap {
	const { safeW, innerW, includeOuterCanvas } = panelDimensions(width, height);
	const padOuter = Math.max(0, Math.min(2, Math.floor((safeW - 4) / 2)));
	// 1-based row: optional canvas spacer (1) + top card pad (1) + header/tabs row (1)
	const row = includeOuterCanvas ? 3 : 2;
	// 1-based col: padOuter + rail glyph (1) + padLeft (2) + 1
	let col = padOuter + 4;
	const compactTabs = innerW < 58;
	const pad = compactTabs ? "" : " ";
	const joinGap = compactTabs ? 1 : 0;
	const tabs: InsightsPanelTabHit[] = [];
	INSIGHTS_TABS.forEach((name, idx) => {
		if (idx > 0) col += joinGap;
		const title = formatTabTitle(name);
		const label = name === p.tab ? `${pad}● ${title}${pad}` : `${pad}${title}${pad}`;
		const w = visibleWidth(label);
		tabs.push({
			tab: name,
			startCol: col,
			endCol: col + Math.max(1, w) - 1,
		});
		col += w;
	});
	return { row, tabs };
}

/** Maximum vertical scroll offset for the TUI3 Insights / Usage panel. */
export function tui3InsightsMaxScroll(
	p: InsightsPanelView,
	width: number,
	height: number,
	theme: Tui3Theme,
): number {
	const { innerW, bodyH } = panelDimensions(width, height);
	const bodyLines = buildInsightsBody(p, innerW, theme);
	return Math.max(0, bodyLines.length - bodyH);
}

/**
 * Native TUI3 full-screen Insights & Usage panel (`/usage`, `/stats`, `/status`, `/config`, `/settings`).
 * Uses Nocturne / Daylight surface hierarchy, elevated pill tabs, two-column desktop / stacked mobile
 * responsive layout, and bounded vertical scrolling with pinned header and footer.
 */
export function renderTui3InsightsPanel(
	p: InsightsPanelView,
	width: number,
	height: number,
	theme: Tui3Theme,
): string[] {
	const { safeW, safeH, innerW, bodyH, includeOuterCanvas } = panelDimensions(width, height);
	const rail = { char: "▎", fg: theme.accentPrimary, padLeft: 2 };
	const card = (content: string): string =>
		paintCardRow(content, safeW, theme.canvasBg, theme.panelBg, 2, rail);

	const compactTabs = innerW < 58;
	const tabsRow = INSIGHTS_TABS.map((name) =>
		renderTabPill(name, name === p.tab, p.focus === "tabs", compactTabs, theme),
	).join(compactTabs ? " " : "");
	const headerRight =
		innerW >= 78
			? paintFg(clipAnsi(sanitizeText(p.model), Math.max(12, innerW - 56)), theme.textDim)
			: "";

	const bodyLines = buildInsightsBody(p, innerW, theme);
	const maxScroll = Math.max(0, bodyLines.length - bodyH);
	const scroll = Math.min(Math.max(0, Math.floor(p.scroll ?? 0)), maxScroll);
	const visibleBody = bodyLines.slice(scroll, scroll + bodyH);

	const compactFooter = innerW < 64;
	const navHint =
		p.focus === "tabs"
			? compactFooter
				? "←→/tab · ↓ body"
				: "←/→/tab switch · ↓ content"
			: maxScroll > 0
				? compactFooter
					? "↑↓ scroll"
					: "↑/↓ scroll · ↑ tabs"
				: "↑ tabs";
	const statsHint =
		p.tab === "stats"
			? p.focus === "content"
				? compactFooter
					? " · ←→ view · r"
					: " · ←/→ overview/models · r range"
				: " · r range"
			: "";
	const copyPart = p.copyNote ? ` · ${paintFgBold(sanitizeText(p.copyNote), theme.accentSuccess)}` : "";
	const scrollPos =
		maxScroll > 0
			? paintFg(`${scroll + 1}–${Math.min(bodyLines.length, scroll + bodyH)}/${bodyLines.length}`, theme.textMuted)
			: "";
	const copyHint = compactFooter ? "^s copy" : "ctrl+s copy";
	const footerLeft = `${paintFg(`${navHint}${statsHint} · ${copyHint} · esc close`, theme.textMuted)}${copyPart}`;

	const out: string[] = [];
	if (includeOuterCanvas) out.push(paintSurfaceBand("", safeW, theme.canvasBg));
	out.push(card(""));
	out.push(card(alignCols(tabsRow, headerRight, innerW)));
	out.push(card(paintFg("─".repeat(innerW), theme.hairline)));
	for (let r = 0; r < bodyH; r++) {
		out.push(card(fitWidth(visibleBody[r] ?? "", innerW)));
	}
	out.push(card(paintFg("─".repeat(innerW), theme.hairline)));
	out.push(card(scrollPos ? alignCols(footerLeft, scrollPos, innerW) : clipAnsi(footerLeft, innerW)));
	out.push(card(""));
	if (includeOuterCanvas) out.push(paintSurfaceBand("", safeW, theme.canvasBg));

	while (out.length < safeH) {
		out.push(paintSurfaceBand("", safeW, theme.canvasBg));
	}
	return out.slice(0, safeH);
}
