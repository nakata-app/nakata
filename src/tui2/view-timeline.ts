/**
 * Transcript row rendering, fleet seals & worker cards, and assistant height scanner.
 * Activity classification/bars live in ./view-timeline-activity.ts; tool/diff/ownership
 * row renderers live in ./view-timeline-tools.ts.
 */

import { activityPhaseVerb } from "../agent/activity.ts";
import { formatUserDisplayText } from "../agent/user-request.ts";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import {
	ansiVisibleWidth,
	inlineMarkdown as mdInline,
	renderStreamedMarkdown,
} from "./markdown.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import { colorToAnsi, type Theme } from "./shared/theme.ts";
import { formatMessageTimestamp } from "./shared/timestamp-format.ts";
import { zeusBoltColor } from "./shared/tui-visuals.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { truncateAnsi } from "./view-chrome.ts";
import type { FleetGroupView } from "./view-state.ts";
import {
	bandLines,
	ledgerSurfaceLines,
	studioCardLines,
	zenMarginLines,
} from "./view-surfaces.ts";
import {
	type ActivityKind,
	type AttachmentSummary,
	activityColor,
	activityCountsLine,
	activityKind,
	activityPhaseColor,
	describeAttachment,
	editStatFragment,
	groupCountsLine,
	groupExplorationRows,
	type LiveActivityPhase,
	lastActivityPhase,
	liveActivityPhase,
	liveVerbFor,
	mcpDisplayName,
	parseDiffCounts,
	renderActivity,
	renderActivityBar,
	renderAttachmentCards,
	renderShellCommandRail,
	renderToolOverlay,
	sanitizeTextLine,
	trimBlankRuns,
} from "./view-timeline-activity.ts";
import {
	isToolCallLine,
	ownershipCountsLine,
	renderOwnershipBlock,
	renderOwnershipTree,
	renderTimelineToolRow,
	toolResultLines,
} from "./view-timeline-tools.ts";
import { LOGO_LINES } from "./view-welcome.ts";
import { parseWireSystemMessage, wireMessageColors } from "./view-wire-dock.ts";

export {
	type ActivityKind,
	type AttachmentSummary,
	activityColor,
	activityCountsLine,
	activityKind,
	activityPhaseColor,
	describeAttachment,
	editStatFragment,
	groupCountsLine,
	groupExplorationRows,
	isToolCallLine,
	type LiveActivityPhase,
	lastActivityPhase,
	liveActivityPhase,
	liveVerbFor,
	mcpDisplayName,
	ownershipCountsLine,
	parseDiffCounts,
	renderActivity,
	renderActivityBar,
	renderAttachmentCards,
	renderOwnershipBlock,
	renderOwnershipTree,
	renderShellCommandRail,
	renderTimelineToolRow,
	renderToolOverlay,
};

export const BOOT_BANNER_PREFIX = `${LOGO_LINES.join("\n")}\n`;

const TRANSCRIPT_SECTION_PREFIXES = ["─── verification", "※ recap:"] as const;
const FLEET_SEAL_PREFIXES = ["● ⚡", "● 🐣", "● 🚀", "● 👾"] as const;

function isTranscriptSectionCard(content: string): boolean {
	return TRANSCRIPT_SECTION_PREFIXES.some((prefix) => content.startsWith(prefix));
}

function isFleetSeal(content: string): boolean {
	return FLEET_SEAL_PREFIXES.some((prefix) => content.startsWith(prefix));
}

/** Paint a sealed fleet card: bold header, green ✓ / red ✗ icons, dim body. */
export function renderFleetSeal(content: string, width: number, theme: Theme): string[] {
	const body = content.split("\n").flatMap((line) => {
		if (line.length === 0) return [""];
		const indent = line.slice(0, line.length - line.trimStart().length);
		const trimmed = line.trimStart();
		let painted: string;
		if (trimmed.startsWith("●")) {
			painted = `${paintBold("●", theme.header)}${paint(trimmed.slice(1), theme.header)}`;
		} else if (trimmed.startsWith("✓")) {
			painted = paint(`${trimmed.slice(0, 1)} ${trimmed.slice(1).trimStart()}`, theme.toolOk);
		} else if (trimmed.startsWith("✗")) {
			painted = paint(`${trimmed.slice(0, 1)} ${trimmed.slice(1).trimStart()}`, theme.toolError);
		} else {
			painted = paint(trimmed, theme.system);
		}
		return wrapLine(indent ? paint(indent, theme.system) + painted : painted, Math.max(1, width));
	});
	return ["", ...body];
}

function renderTranscriptSectionCard(
	content: string,
	width: number,
	color: string | undefined,
): string[] {
	const [firstLine = "", ...restLines] = content.split("\n");
	const normalized = [
		firstLine.replace(/^───\s+/, "").replace(/\s+───\s*$/, ""),
		...restLines,
	].join("\n");
	const body = normalized
		.split("\n")
		.flatMap((line) =>
			line.length === 0 ? [""] : wrapLine(paint(line, color), Math.max(1, width)),
		);
	return ["", ...body, ""];
}

function renderWireSystemRow(
	content: string,
	width: number,
	theme: Theme,
): string[] | null {
	const parsed = parseWireSystemMessage(content);
	if (!parsed) return null;
	const colors = wireMessageColors(theme.name === "light" ? "light" : "dark");
	const rail = `${paint("▎", colors.accent)} `;
	const innerW = Math.max(8, width - 2);
	const out: string[] = [
		`${rail}${wrapLine(`${paintBold("⚠ wire", colors.accent)} ${paint(`· ${parsed.headerTag}`, colors.accent)}`, innerW)[0] ?? ""}`,
	];
	if (parsed.bodyText) {
		for (const rawLine of parsed.bodyText.split("\n")) {
			if (!rawLine.trim()) {
				out.push(rail.trimEnd());
				continue;
			}
			for (const wrapped of wrapLine(paint(rawLine, colors.body), innerW)) {
				out.push(`${rail}${wrapped}`);
			}
		}
	}
	if (parsed.noteText) {
		for (const noteLine of parsed.noteText.split("\n")) {
			if (!noteLine.trim()) continue;
			for (const wrapped of wrapLine(paint(noteLine, colors.note), innerW)) {
				out.push(`${rail}${wrapped}`);
			}
		}
	}
	return out;
}

/** Zero-allocation ASCII inline-prose height scanner (returns undefined when full reflow needed). */
export function measureSimpleAssistantRowHeight(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	timestampStage: number,
): number | undefined {
	if (
		width < 1 ||
		row.kind !== "assistant" ||
		row.status !== "complete" ||
		row.createdAt !== undefined ||
		timestampStage >= 1 ||
		theme.presentation === "studio" ||
		theme.presentation === "zen" ||
		theme.presentation === "ledger"
	) {
		return undefined;
	}

	const content = row.content;
	let start = 0;
	let end = content.length;
	while (start < end && content.charCodeAt(start) === 10) start++;
	while (end > start && content.charCodeAt(end - 1) === 10) end--;
	if (start === end) return 1;

	let height = 0;
	let i = start;
	while (i < end) {
		let visible = 0;
		let delimiter = 0;
		let inside = 0;
		let leading = true;
		for (; i < end && content.charCodeAt(i) !== 10; i++) {
			const code = content.charCodeAt(i);
			if (
				code < 32 ||
				code >= 127 ||
				code === 92 ||
				code === 124 ||
				code === 91 ||
				code === 93 ||
				code === 60 ||
				code === 62
			) {
				return undefined;
			}
			if (leading && code !== 32) {
				leading = false;
				if (
					code === 35 ||
					code === 62 ||
					(code >= 48 && code <= 57) ||
					((code === 42 || code === 45 || code === 43) && content.charCodeAt(i + 1) === 32)
				) {
					return undefined;
				}
			}
			let marker = 0;
			let size = 1;
			if (code === 42) {
				if (content.charCodeAt(i + 1) === 42) {
					marker = 2;
					size = 2;
				} else {
					marker = 1;
				}
			} else if (code === 95) {
				if (content.charCodeAt(i + 1) === 95 || content.charCodeAt(i - 1) === 95) return undefined;
				marker = 3;
			} else if (code === 126) {
				if (content.charCodeAt(i + 1) !== 126) return undefined;
				marker = 4;
				size = 2;
			} else if (code === 96) {
				marker = 5;
			}
			if (marker !== 0) {
				if (delimiter === 0) {
					delimiter = marker;
					inside = 0;
				} else if (delimiter === marker && inside > 0) {
					delimiter = 0;
				} else {
					return undefined;
				}
				i += size - 1;
			} else {
				visible++;
				if (delimiter !== 0) inside++;
			}
			if (visible > width) return undefined;
		}
		if (delimiter !== 0) return undefined;
		height++;
		let newlines = 0;
		while (i < end && content.charCodeAt(i) === 10) {
			i++;
			newlines++;
		}
		if (newlines > 1) height++;
	}
	return height;
}

function wrapAssistantMarkdownLines(content: string, theme: Theme, width: number): string[] {
	return renderStreamedMarkdown(trimBlankRuns(content), theme, width).flatMap((l) =>
		l.includes("+---") || l.includes(" | ") ? [l] : wrapLine(l, width),
	);
}

function renderUserTranscriptRow(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	timestampLabel: string | null,
	timestamp: string | null,
): string[] {
	const display = formatUserDisplayText(row.content);
	if (display.isReminderOnly) {
		const suffix = display.hiddenLines > 0 ? ` (+${display.hiddenLines} lines)` : "";
		return wrapLine(
			`${paint("↳ reminder", theme.assistant)} ${paint(`${display.text}${suffix}`, theme.system)}`,
			Math.max(1, width - 2),
		).map((l) => ` ${l}`);
	}
	const steerLead = row.steered
		? `${paint("↳", theme.assistant)} ${paint("•", theme.toolError)} `
		: "";
	const lines = display.text.split("\n");
	const attachments = renderAttachmentCards(row.attachments ?? [], width, theme);

	if (theme.presentation === "studio") {
		const innerWidth = Math.max(1, width - 4);
		const accent = theme.userRail ?? theme.header;
		const body = lines.flatMap((line, li) =>
			wrapLine(paint(`${li === 0 ? steerLead : ""}${line}`, theme.user), innerWidth),
		);
		const titleText = row.steered ? "USER · steered" : "USER";
		return [
			...attachments,
			...studioCardLines(
				body,
				width,
				theme,
				theme.userBg,
				titleText,
				accent,
				theme.hairline ?? theme.markdown.border,
			),
		];
	}
	if (theme.presentation === "zen") {
		const zenCols = width >= 48 ? 10 : 5;
		const innerWidth = Math.max(1, width - zenCols);
		const accent = theme.userRail ?? theme.header;
		const body = lines.flatMap((line, li) =>
			wrapLine(paintBold(`${li === 0 ? steerLead : ""}${line}`, theme.user), innerWidth),
		);
		return ["", ...attachments, ...zenMarginLines(body, width, theme, "YOU", accent), ""];
	}
	if (theme.presentation === "ledger") {
		const innerWidth = Math.max(1, width - 3);
		const accent = theme.userRail ?? theme.header;
		const headTag = row.steered
			? `${paintBold("PROMPT", accent)}  ${paint("↳ steered", theme.toolError)}`
			: paintBold("PROMPT", accent);
		const head =
			timestampLabel && ansiVisibleWidth(headTag) + timestampLabel.length + 2 <= innerWidth
				? ` ${headTag}${" ".repeat(Math.max(2, innerWidth - ansiVisibleWidth(headTag) - timestampLabel.length))}${paint(timestampLabel, theme.composerHint ?? theme.system)}`
				: ` ${headTag}`;
		const body = lines.flatMap((line, li) =>
			wrapLine(paint(`${li === 0 ? steerLead : ""}${line}`, theme.user), innerWidth).map(
				(l) => ` ${l}`,
			),
		);
		return [
			paint("─".repeat(Math.max(1, width)), theme.hairline ?? theme.system),
			...attachments,
			...bandLines([head, ...body, ""], width, theme, theme.userBg, true),
		];
	}
	const bodyWidth = Math.max(1, width - 1);
	const body = lines.flatMap((line, li) =>
		wrapLine(paint(`${li === 0 ? steerLead : ""}${line}`, theme.user), bodyWidth),
	);
	return [
		paint("─".repeat(Math.max(1, width)), theme.system),
		...(timestamp ? [timestamp] : []),
		...attachments,
		...bandLines([""], width, theme, theme.userBg, true),
		...bandLines(body, width, theme, theme.userBg, true),
		...bandLines([""], width, theme, theme.userBg, true),
	];
}

function renderAssistantTranscriptRow(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	timestampLabel: string | null,
	timestamp: string | null,
	animationTimeMs: number,
): string[] {
	const content = row.content;
	if (theme.presentation === "studio") {
		const body = wrapAssistantMarkdownLines(content, theme, Math.max(1, width - 4));
		return studioCardLines(
			body,
			width,
			theme,
			theme.assistantBg ?? theme.userBg,
			"NAKATA",
			theme.toolRunning,
			theme.hairline ?? theme.markdown.border,
		);
	}
	if (theme.presentation === "zen") {
		const zenCols = width >= 48 ? 10 : 5;
		const body = wrapAssistantMarkdownLines(content, theme, Math.max(1, width - zenCols));
		return [...zenMarginLines(body, width, theme, "NAKATA", theme.toolRunning), ""];
	}
	if (theme.presentation === "ledger") {
		const innerWidth = Math.max(1, width - 3);
		const muted = theme.composerHint ?? theme.system;
		const headTag = paintBold("NAKATA", theme.toolTarget ?? theme.header);
		const head =
			timestampLabel && ansiVisibleWidth(headTag) + timestampLabel.length + 2 <= innerWidth
				? `${headTag}${" ".repeat(Math.max(2, innerWidth - ansiVisibleWidth(headTag) - timestampLabel.length))}${paint(timestampLabel, muted)}`
				: headTag;
		const body = wrapAssistantMarkdownLines(content, theme, innerWidth);
		return ledgerSurfaceLines(
			[head, ...body, ""],
			width,
			theme,
			theme.assistantBg ?? theme.userBg,
			"│",
			theme.hairline ?? theme.markdown.border,
			1,
		);
	}
	const body = wrapAssistantMarkdownLines(content, theme, width);
	if (theme.name === "aurora-v2" && row.status === "live" && body.length > 0) {
		const tail = body.length - 1;
		const phase = Math.floor(animationTimeMs / 180) % 5;
		const glow =
			phase === 2
				? "rgb(255,255,255)"
				: phase === 1 || phase === 3
					? "rgb(225,238,255)"
					: theme.assistant;
		body[tail] = `${colorToAnsi(glow)}${body[tail]}${RESET}`;
	}
	return [...(timestamp ? [timestamp] : []), ...body];
}

function renderSpecialToolTranscriptRow(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	timestamp: string | null,
	animationTimeMs: number,
	hoveredRow: number | null,
): string[] {
	if (row.name === "Compact") {
		const color =
			row.status === "error"
				? theme.toolError
				: row.status === "live"
					? theme.toolRunning
					: theme.toolOk;
		const headline = `${paintBold("●", color)} ${paintBold("Compact", theme.assistant)}`;
		if (row.status === "live") {
			const elapsed = Math.max(0, animationTimeMs - (row.createdAt ?? animationTimeMs));
			return [
				...wrapLine(headline, width),
				...wrapLine(paint(`  └ Compacting… ${(elapsed / 1000).toFixed(1)}s`, theme.thinking), width),
			];
		}
		return [...wrapLine(headline, width), ...toolResultLines(row, width, theme)];
	}
	if (row.planItems && row.planItems.length > 0) {
		const headline = wrapLine(`${paintBold("●", theme.question)} ${paintBold("Plan", theme.assistant)}`, width);
		const checklist = row.planItems.flatMap((item, index) => {
			const complete = item.status === "completed";
			const active = item.status === "in_progress";
			const glyph = complete ? "⟦✓⟧" : active ? "⟦▸⟧" : "⟦ ⟧";
			const color = complete ? theme.toolOk : active ? theme.permission : theme.system;
			const prefix = index === row.planItems!.length - 1 ? "  └ " : "  ├ ";
			return wrapLine(paint(`${prefix}${glyph} ${item.text}`, color), width);
		});
		return [...headline, ...checklist];
	}
	if (row.name === "AskUserQuestion" && row.preview?.trim()) {
		const mark = paintBold("●", row.status === "error" ? theme.toolError : theme.question);
		const headline = wrapLine(`${mark} ${paintBold("Asked a question", theme.assistant)}`, width);
		const count = row.content.trim() ? row.content.replace(/\r/g, "").split("\n").length : 0;
		const suffix = row.status === "live" ? "" : count > 1 ? ` (+${count - 1} lines, ctrl+o)` : "";
		const detail = wrapLine(paint(`  └ ${row.preview.trim()}${suffix}`, theme.question), width);
		return row.collapsed
			? [...headline, ...detail]
			: [...headline, ...detail, ...toolResultLines(row, width, theme)];
	}
	return [
		...(row.activityPhase && timestamp ? [timestamp] : []),
		...renderTimelineToolRow(row, width, theme, hoveredRow !== null),
	];
}

/** Render one transcript row into terminal lines (ANSI-painted). */
export function renderTranscriptRow(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	timestampStage = 0,
	animationTimeMs = 0,
	hoveredRow: number | null = null,
): string[] {
	const content = row.content;
	const timestampLabel =
		row.createdAt !== undefined &&
		(row.kind === "user" || row.kind === "assistant" || Boolean(row.activityPhase))
			? formatMessageTimestamp(row.createdAt, timestampStage >= 1, timestampStage >= 1)
			: null;
	const timestamp =
		timestampLabel !== null
			? `${" ".repeat(Math.max(0, width - ansiVisibleWidth(timestampLabel)))}${paint(timestampLabel, theme.system)}`
			: null;

	switch (row.kind) {
		case "user":
			return renderUserTranscriptRow(row, width, theme, timestampLabel, timestamp);
		case "assistant":
			return renderAssistantTranscriptRow(
				row,
				width,
				theme,
				timestampLabel,
				timestamp,
				animationTimeMs,
			);
		case "thinking": {
			const live = row.status === "live";
			const collapsed = row.collapsed !== false;
			const expandable = content.trim().length > 0;
			const header = `✻ Thinking…${expandable ? (collapsed ? " ▸" : " ▾") : ""}`;
			const out: string[] = [];
			let headerLine = collapsed ? paint(header, theme.assistant) : paintBold(header, theme.assistant);
			if (live && collapsed) {
				const elapsed = Math.max(0, animationTimeMs - (row.createdAt ?? animationTimeMs));
				const secs = Math.floor(elapsed / 1000);
				headerLine += paint(` ${secs > 0 ? `${secs}s` : `${elapsed}ms`}`, theme.system);
			}
			out.push(headerLine);
			if (!collapsed && expandable) {
				const body = content.replace(/\n{2,}/g, "\n").trim().split("\n").slice(-10);
				for (const ln of body) out.push(`\x1b[3m${paint(`  ${ln}`, theme.system)}${RESET}`);
			}
			return out.flatMap((l) => wrapLine(l, width));
		}
		case "activity": {
			const phase = row.phase;
			const quiet = row.importance === "quiet" || !phase;
			const lines = trimBlankRuns(content).split("\n");
			const narrationColor = theme.activityNarration ?? theme.assistant;
			if (quiet) {
				const first = `${paintBold("•", theme.question)} ${paint(mdInline(lines[0] ?? "", theme), narrationColor)}`;
				return wrapLine(first, width).map((l, i) => (i === 0 ? l : `  ${l}`));
			}
			const verb = activityPhaseVerb(phase);
			const markerColor = activityPhaseColor(phase, theme);
			const header = `${paintBold("●", markerColor)} ${paintBold(verb, theme.assistant)}`;
			const body = lines.slice(1).map((ln) => paint(`  └ ${mdInline(ln, theme)}`, narrationColor));
			const first = paint(`  └ ${mdInline(lines[0] ?? "", theme)}`, narrationColor);
			return [...wrapLine(header, width), ...wrapLine(first, width), ...body.flatMap((l) => wrapLine(l, width))];
		}
		case "tool":
			return renderSpecialToolTranscriptRow(row, width, theme, timestamp, animationTimeMs, hoveredRow);
		case "system": {
			const color = row.status === "error" ? theme.toolError : theme.system;
			const text = content.split("\n").map(sanitizeTextLine);
			if (isFleetSeal(content)) {
				return renderFleetSeal(text.join("\n"), width, theme);
			}
			const joined = text.join("\n");
			if (joined.startsWith("[wire ")) {
				const wireRows = renderWireSystemRow(joined, width, theme);
				if (wireRows) return wireRows;
			}
			if (joined.startsWith(BOOT_BANNER_PREFIX)) {
				const rest = joined.slice(BOOT_BANNER_PREFIX.length);
				return rest.split("\n").flatMap((line) => wrapLine(paint(line, color), width));
			}
			if (isTranscriptSectionCard(joined)) {
				return renderTranscriptSectionCard(joined, width, theme.permission);
			}
			return text.flatMap((l) => wrapLine(paint(l, color), width));
		}
		default:
			return content.split("\n").flatMap((l) => wrapLine(sanitizeTextLine(l), width));
	}
}

/** Render one fleet/zeus/nest/agent progress card. */
export function renderFleetGroup(
	g: FleetGroupView,
	width: number,
	theme: Theme,
	focus?: number | null,
	animationTimeMs = 0,
): string[] {
	const out: string[] = [];
	const anyRunning = g.workers.some((w) => w.phase === "start" || w.phase === "running");
	const isZeus = g.source === "zeus" || g.source === "mcp-zeus";
	const headerColor = isZeus ? theme.toolOk : g.source === "agent" ? "#B388FF" : theme.header;
	const doneCount = g.workers.filter((w) => w.phase === "done" || w.phase === "error").length;
	const totalCount = g.workers.length;
	const progress = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
	const runningCount = totalCount - doneCount;
	const liveStatus = anyRunning
		? `  ← ${totalCount} agent · ${doneCount}/${totalCount} · ${progress}% · ${runningCount} live`
		: "";
	out.push(paintBold(`● ${g.label}${liveStatus}`, headerColor));
	for (const w of g.workers) {
		const running = w.phase === "start" || w.phase === "running";
		const icon = w.phase === "error" ? "✗" : running ? "⚡" : "✓";
		const iconPainted = isZeus && running ? paint(icon, zeusBoltColor(animationTimeMs)) : icon;
		const task = w.task.length > 44 ? `${w.task.slice(0, 43)}…` : w.task;
		const left = `  ${iconPainted} ${w.workerType}  ${task}`;
		let right = "";
		if (running) {
			right = sanitizeTextLine(w.activity ?? "working…").replace(/[\r\n]+/g, " ").trim() || "working…";
		} else {
			const parts: string[] = [];
			if (w.elapsedMs !== undefined) {
				const sec = Math.max(0, w.elapsedMs) / 1000;
				parts.push(sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m ${Math.floor(sec % 60)}s`);
			}
			const tot = w.tokens ? w.tokens.input + w.tokens.output : 0;
			if (tot > 0) parts.push(`↓ ${tot >= 1000 ? `${(tot / 1000).toFixed(1)}k` : tot} tokens`);
			right = parts.join(" · ");
		}
		const summary =
			!running && w.summary
				? `${w.summary.length > 72 ? `${w.summary.slice(0, 71)}…` : w.summary}${
						w.confidence !== null && w.confidence !== undefined ? ` (${w.confidence}%)` : ""
					}`
				: "";
		const focused = focus === w.index;
		const rowLine = right ? `${left}  ${right}` : left;
		out.push(
			...wrapLine(
				paint(focused ? `${rowLine} ◀` : rowLine, running ? theme.toolRunning : theme.system),
				width,
			),
		);
		if (summary) {
			out.push(...wrapLine(paint(`      ${summary}`, theme.system), width));
		}
		if (focused) {
			out.push(...wrapLine(paint("      Enter open session · ←/→ switch agent", theme.system), width));
		}
		if (running && focus === null && w.activityLog) {
			for (const ln of w.activityLog.slice(0, -1)) {
				out.push(...wrapLine(paint(`      ↳ ${ln}`, theme.system), width));
			}
		}
		if (focused && w.outputTail) {
			const tailLines = w.outputTail.split("\n").slice(-10);
			const inner = Math.max(1, width - 8);
			const contentWidth = Math.max(1, inner - 1);
			out.push(`      ${paint("┌", theme.system)}${paint("─".repeat(inner), theme.system)}${paint("┐", theme.system)}`);
			for (const ln of tailLines) {
				const text = truncateAnsi(sanitizeTextLine(ln) || " ", contentWidth);
				const visible = ansiVisibleWidth(text);
				const pad = Math.max(0, contentWidth - visible);
				out.push(
					`      ${paint("│", theme.system)} ${paint(text, theme.system)}${" ".repeat(pad)}${paint("│", theme.system)}`,
				);
			}
			out.push(`      ${paint("└", theme.system)}${paint("─".repeat(inner), theme.system)}${paint("┘", theme.system)}`);
		}
	}
	return out;
}
