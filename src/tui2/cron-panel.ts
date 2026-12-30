// Schedule & Cron status strip (above/below composer) + interactive /cron inspector panel.
//
// Gives the operator AGY-style visibility into every active cron, timer, /loop,
// wakeup, one-shot, and scheduled task:
//   - Live countdown ("in 4m 12s") + local fire clock ("@21:40") + cadence ("every 5 min")
//   - Explicit prompt/content preview right on screen (never an opaque "1 cron")
//   - Full-content interactive /cron inspector with ↑/↓ selection, live ticking,
//     full wrapped prompt body, log path, and safe d -> y/n cancellation.

import { compactPromptText, formatInCountdown } from "../tasks/schedule-summary.ts";
import {
	clipAnsi,
	paintCardRow,
	paintFg,
	paintFgBold,
	visibleWidth,
} from "../tui3/ansi-compose.ts";
import type { Tui3Theme } from "../tui3/theme.ts";
import { ansiVisibleWidth } from "./markdown.ts";
import { paint, paintBold } from "./shared/paint.ts";
import type { Theme } from "./shared/theme.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { fitAnsi, paintSelected, truncateAnsi } from "./view-chrome.ts";
import { wrapPlainWords } from "./view-panel-overlays.ts";
import type { ActiveScheduleItem, CronPanelView } from "./view-state.ts";

function sourceTag(source: ActiveScheduleItem["source"]): string {
	switch (source) {
		case "cron":
			return "cron";
		case "session":
			return "sched";
		case "loop":
			return "loop";
		case "wakeup":
			return "wakeup";
		case "oneshot":
			return "once";
		case "task":
			return "task";
	}
}

function isGenericTitle(title: string): boolean {
	return /^(?:sched-\d+|loop|wakeup|once-\d+)$/.test(title);
}

function formatStripTiming(item: ActiveScheduleItem): string {
	const rem = formatInCountdown(item.remainingMs, item.remainingText);
	const clock = item.clockText ? ` @${item.clockText.slice(0, 5)}` : "";
	if (item.source === "cron" || item.source === "loop" || item.source === "task") {
		return `${item.cadence} · ${rem}${clock}`;
	}
	return `${rem}${clock}`;
}

function formatStripBody(item: ActiveScheduleItem, maxChars: number): string {
	if (maxChars <= 4) return "";
	const rawPrompt = compactPromptText(item.prompt, Math.max(12, maxChars));
	if (isGenericTitle(item.title)) {
		return `"${compactPromptText(item.prompt, Math.max(8, maxChars - 2))}"`;
	}
	const prefix = `${item.title}: `;
	const rem = maxChars - prefix.length;
	if (rem < 10) return compactPromptText(item.title, maxChars);
	return `${prefix}"${compactPromptText(rawPrompt, Math.max(6, rem - 2))}"`;
}

/**
 * Compact 1-2 line status strip for TUI2 (paired next to renderGoalStatus)
 * showing live countdown, cadence, and prompt content for active crons/timers.
 */
export function renderScheduleStrip(
	items: readonly ActiveScheduleItem[] | undefined,
	width: number,
	theme: Theme,
	blink = false,
): string[] {
	if (!items || items.length === 0 || width < 24) return [];
	const visible = items.slice(0, 2);
	const extraCount = Math.max(0, items.length - visible.length);
	const out: string[] = [];

	visible.forEach((item, idx) => {
		const isLast = idx === visible.length - 1;
		const glyph = item.liveInSession && blink ? "·" : "⏱";
		const tag = sourceTag(item.source);
		const timing = formatStripTiming(item);
		const rightHint = isLast
			? extraCount > 0
				? `+${extraCount} more · /cron`
				: "/cron"
			: "";
		const headPlain = `${glyph} ${tag} · ${timing}`;
		const rightW = rightHint ? rightHint.length + 2 : 0;
		const bodyBudget = Math.max(0, width - headPlain.length - rightW - 3);
		const bodyText = bodyBudget >= 10 ? formatStripBody(item, bodyBudget) : "";
		const leftStyled =
			`${paintBold(`${glyph} ${tag}`, item.urgent ? theme.permission : theme.toolRunning)} ` +
			`${paint("·", theme.system)} ` +
			`${paintBold(timing, item.urgent ? theme.permission : theme.header)}` +
			(bodyText ? ` ${paint("·", theme.system)} ${paint(bodyText, theme.assistant)}` : "");
		const rightStyled = rightHint ? paint(rightHint, theme.system) : "";
		const leftW = ansiVisibleWidth(leftStyled);
		const gap = rightStyled ? Math.max(1, width - leftW - ansiVisibleWidth(rightStyled)) : 0;
		const line = rightStyled && leftW + 1 + ansiVisibleWidth(rightStyled) <= width
			? `${leftStyled}${" ".repeat(gap)}${rightStyled}`
			: truncateAnsi(leftStyled, width);
		out.push(fitAnsi(line, width));
	});

	return out;
}

/**
 * Sleek TUI3 card strip rendered above/below the composer when any cron, timer,
 * or /loop is active so countdown + content stay visible without running /cron.
 */
export function renderTui3ScheduleStrip(
	items: readonly ActiveScheduleItem[] | undefined,
	width: number,
	theme: Tui3Theme,
	blink = false,
): string[] {
	if (!items || items.length === 0 || width < 28) return [];
	const visible = items.slice(0, 2);
	const extraCount = Math.max(0, items.length - visible.length);
	const innerW = Math.max(1, width - 8);
	const out: string[] = [];

	visible.forEach((item, idx) => {
		const isLast = idx === visible.length - 1;
		const glyph = item.liveInSession && blink ? "·" : "⏱";
		const accent = item.urgent ? theme.accentWarning : theme.accentSecondary;
		const tag = sourceTag(item.source);
		const timing = formatStripTiming(item);
		const rightHint = isLast
			? extraCount > 0
				? `+${extraCount} more · /cron`
				: "/cron"
			: "";
		const headPlain = `${glyph} ${tag} · ${timing}`;
		const rightW = rightHint ? rightHint.length + 2 : 0;
		const bodyBudget = Math.max(0, innerW - headPlain.length - rightW - 3);
		const bodyText = bodyBudget >= 10 ? formatStripBody(item, bodyBudget) : "";
		const leftStyled =
			`${paintFgBold(`${glyph} ${tag}`, accent)}` +
			`${paintFg(" · ", theme.textDim)}` +
			`${paintFgBold(timing, theme.textPrimary)}` +
			(bodyText ? `${paintFg(" · ", theme.textDim)}${paintFg(bodyText, theme.textSecondary)}` : "");
		const rightStyled = rightHint ? paintFg(rightHint, theme.textMuted) : "";
		const leftW = visibleWidth(leftStyled);
		const rW = visibleWidth(rightStyled);
		const content =
			rightStyled && leftW + 2 + rW <= innerW
				? `${leftStyled}${" ".repeat(innerW - leftW - rW)}${rightStyled}`
				: clipAnsi(leftStyled, innerW);
		const rail = { char: "▎", fg: accent, padLeft: 2 };
		out.push(paintCardRow(content, width, theme.canvasBg, theme.panelBg, 2, rail));
	});

	return out;
}

/**
 * Interactive /cron inspector overlay: selectable list of every active cron,
 * session timer, /loop, wakeup, one-shot, and task, plus a full detail pane
 * showing cadence, live countdown, next-run clock, status, full prompt, and log.
 */
export function renderCronPanel(
	panel: CronPanelView,
	width: number,
	height: number,
	theme: Theme,
): string[] {
	const safeW = Math.max(24, width);
	const safeH = Math.max(8, height);
	const out: string[] = [];

	const note = panel.statusNote?.trim()
		? `  ${paint(panel.statusNote.trim(), theme.toolOk)}`
		: "";
	out.push(
		truncateAnsi(
			`${paintBold(`⏱ Scheduled Crons & Timers (${panel.items.length})`, theme.header)}${note}`,
			safeW,
		),
	);
	out.push("");

	if (panel.items.length === 0) {
		out.push(paint("No active crons, timers, or loops.", theme.system));
		out.push("");
		out.push(
			...wrapPlainWords(
				"Ask Nakata to schedule a recurring check (Schedule / CronCreate), or run /schedule 30m <task> or /loop 5m <prompt>.",
				safeW,
			).map((l) => paint(l, theme.assistant)),
		);
		out.push("");
		out.push(paint("r refresh · Esc close", theme.system));
		return out.slice(0, safeH);
	}

	const selIdx = Math.max(0, Math.min(panel.selected, panel.items.length - 1));
	const selected = panel.items[selIdx]!;

	// Split height between selectable list (top) and full detail card (bottom).
	const footerRows = panel.confirmCancel ? 3 : 2;
	const availBody = Math.max(4, safeH - 2 - footerRows);
	const maxListRows = Math.min(
		panel.items.length,
		Math.max(2, Math.min(7, Math.floor(availBody * 0.45))),
	);
	let start = 0;
	if (panel.items.length > maxListRows) {
		start = Math.max(
			0,
			Math.min(selIdx - Math.floor(maxListRows / 2), panel.items.length - maxListRows),
		);
	}
	const end = Math.min(panel.items.length, start + maxListRows);

	if (start > 0) out.push(paint(`  ↑ ${start} more`, theme.system));
	for (let i = start; i < end; i++) {
		const item = panel.items[i]!;
		const isSel = i === selIdx;
		const cursor = isSel ? "▸" : " ";
		const tag = `[${sourceTag(item.source)}]`;
		const rem = formatInCountdown(item.remainingMs, item.remainingText);
		const clock = item.clockText ? ` @${item.clockText.slice(0, 5)}` : "";
		const titlePart = isGenericTitle(item.title) ? item.cadence : `${item.title} · ${item.cadence}`;
		const fixedPrefix = `${cursor} ${i + 1}. ${tag} ${rem}${clock}  ${titlePart}`;
		const promptBudget = Math.max(0, safeW - fixedPrefix.length - 3);
		const promptSnip =
			promptBudget >= 10 ? ` — ${compactPromptText(item.prompt, promptBudget)}` : "";
		const plainRow = `${fixedPrefix}${promptSnip}`;
		if (isSel) {
			out.push(paintSelected(truncateAnsi(plainRow, safeW), true, theme, undefined, undefined, safeW));
		} else {
			const styled =
				`${paint(`${cursor} ${i + 1}.`, theme.system)} ` +
				`${paint(tag, theme.toolRunning)} ` +
				`${paintBold(`${rem}${clock}`, item.urgent ? theme.permission : theme.header)}  ` +
				`${paint(titlePart, theme.assistant)}` +
				`${promptSnip ? paint(promptSnip, theme.system) : ""}`;
			out.push(truncateAnsi(styled, safeW));
		}
	}
	if (end < panel.items.length) {
		out.push(paint(`  ↓ ${panel.items.length - end} more`, theme.system));
	}

	out.push(paint("─".repeat(Math.min(safeW, 96)), theme.system));

	// Detail section for the selected item (full unwrapped prompt & exact timing).
	const detailLines: string[] = [];
	detailLines.push(
		`${paintBold("Job:", theme.header)} ${paintBold(selected.title, theme.assistant)}  ${paint(`[${selected.source} · ${selected.status}]`, theme.system)}`,
	);
	const exprInfo =
		selected.cronExpression && !selected.cadence.includes(selected.cronExpression)
			? ` (${selected.cronExpression})`
			: "";
	detailLines.push(
		`${paintBold("Schedule:", theme.header)} ${paint(`${selected.cadence}${exprInfo}`, theme.assistant)}`,
	);
	const nextDetail =
		selected.remainingMs !== null
			? `${formatInCountdown(selected.remainingMs, selected.remainingText)}${selected.clockText ? `  (${selected.clockText})` : ""}`
			: selected.remainingText;
	detailLines.push(
		`${paintBold("Next run:", theme.header)} ${paintBold(nextDetail, selected.urgent ? theme.permission : theme.toolOk)}`,
	);
	if (selected.logPath) {
		detailLines.push(`${paintBold("Log:", theme.header)} ${paint(selected.logPath, theme.system)}`);
	}
	detailLines.push(`${paintBold("Content:", theme.header)}`);

	const promptWidth = Math.max(16, safeW - 2);
	const rawPromptLines = (selected.prompt || "(no prompt)").replace(/\r\n/g, "\n").split("\n");
	const wrappedPrompt: string[] = [];
	for (const line of rawPromptLines) {
		if (!line.trim()) {
			wrappedPrompt.push("");
			continue;
		}
		for (const wl of wrapLine(paint(line, theme.assistant), promptWidth)) {
			wrappedPrompt.push(`  ${wl}`);
		}
	}

	const remainingForDetail = Math.max(1, safeH - out.length - footerRows);
	const detailMetaCount = detailLines.length;
	const promptBudgetRows = Math.max(1, remainingForDetail - detailMetaCount);

	for (const dl of detailLines.slice(0, remainingForDetail)) {
		out.push(truncateAnsi(dl, safeW));
	}
	if (remainingForDetail > detailMetaCount) {
		if (wrappedPrompt.length <= promptBudgetRows) {
			out.push(...wrappedPrompt);
		} else {
			out.push(...wrappedPrompt.slice(0, Math.max(1, promptBudgetRows - 1)));
			out.push(
				paint(
					`  … (${wrappedPrompt.length - Math.max(1, promptBudgetRows - 1)} more lines)`,
					theme.system,
				),
			);
		}
	}

	out.push("");
	if (panel.confirmCancel) {
		out.push(
			truncateAnsi(
				paintBold(
					`Cancel/delete "${selected.title}"? Press y to confirm, n or Esc to keep.`,
					theme.toolError,
				),
				safeW,
			),
		);
	}
	out.push(
		truncateAnsi(
			paint("↑/↓ select · d delete/cancel · r refresh · Esc/q close", theme.system),
			safeW,
		),
	);

	return out.slice(0, safeH);
}
