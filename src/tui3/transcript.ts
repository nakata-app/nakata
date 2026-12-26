import { activityPhaseVerb } from "../agent/activity.ts";
import { formatUserDisplayText } from "../agent/user-request.ts";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { formatMessageTimestamp } from "../tui2/shared/timestamp-format.ts";
import { wrapLine } from "../tui2/shared/wrap-line.ts";
import { describeAttachment } from "../tui2/view.ts";
import { parseWireSystemMessage, wireMessageColors } from "../tui2/view-wire-dock.ts";
import type { ActivityPhase } from "../types/core.ts";
import {
	paintCardRow,
	paintFg,
	paintFgBold,
	paintSurfaceBand,
} from "./ansi-compose.ts";
import { renderTui3InlineMarkdown, renderTui3Markdown } from "./markdown.ts";
import type { Tui3Theme } from "./theme.ts";
import { renderTui3Thinking } from "./thought-light.ts";
import { isInlineToolRow, renderTui3ToolRow } from "./tool-cards.ts";

function sanitizeTranscriptText(text: string): string {
	return text
		.replace(/[\x08\x0b\x0c]/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
		.replace(/[\u0080-\u009f]/g, "\ufffd");
}

/**
 * Floating left-bordered user card on `panelBg` (`#141414`), inset by 2 canvas
 * columns with top/bottom breathing padding and zero `YOU` / horizontal rule noise.
 */
function renderUserRow(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	timestampStage = 0,
	hovered = false,
): string[] {
	const safe = sanitizeTranscriptText(row.content).trimEnd();
	const display = formatUserDisplayText(safe);
	if (display.isReminderOnly) {
		const badge =
			display.hiddenLines > 0
				? ` ${paintFg(`(+${display.hiddenLines} lines)`, theme.textDim)}`
				: "";
		const summary = `${paintFg("↳ reminder", theme.accentSecondary)} ${paintFg(display.text, theme.textMuted)}${badge}`;
		return wrapLine(summary, Math.max(12, width - 7)).map((w, idx) =>
			paintSurfaceBand(`${idx === 0 ? "     " : "       "}${w}`, width, theme.canvasBg),
		);
	}
	const lines = display.text ? display.text.split("\n") : [""];
	const railFg = row.steered ? theme.accentSecondary : theme.accentPrimary;
	const rail = { char: "▎", fg: railFg, padLeft: 2 };
	const cardBg = hovered ? theme.hoverBg : theme.elevatedBg;
	const cardInnerW = Math.max(1, width - 8);
	const ts =
		timestampStage > 0 && row.createdAt !== undefined
			? formatMessageTimestamp(row.createdAt, timestampStage >= 1, timestampStage >= 2)
			: "";

	const out: string[] = [paintCardRow("", width, theme.canvasBg, cardBg, 2, rail)];

	lines.forEach((ln, lineIdx) => {
		if (!ln.trim()) {
			out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
			return;
		}
		const wrapped = wrapLine(paintFg(ln, theme.textPrimary), Math.max(1, cardInnerW - 2));
		wrapped.forEach((w, wrapIdx) => {
			const lead = lineIdx === 0 && wrapIdx === 0 ? `${paintFgBold(row.steered ? "↳" : "›", railFg)} ` : "  ";
			out.push(paintCardRow(`${lead}${w}`, width, theme.canvasBg, cardBg, 2, rail));
		});
	});

	if (row.attachments && row.attachments.length > 0) {
		let imgIdx = 0;
		let vidIdx = 0;
		for (const a of row.attachments) {
			const num = a.kind === "image" ? ++imgIdx : ++vidIdx;
			const summary = describeAttachment(a, num);
			const metaParts = summary.titleParts.slice(1, -1);
			const meta = metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : "";
			const chip = `${paintFgBold(summary.label, theme.accentSecondary)}${meta ? paintFg(meta, theme.textMuted) : ""} ${paintFg(`· ${summary.name}`, theme.textPrimary)}`;
			for (const w of wrapLine(chip, cardInnerW)) {
				out.push(paintCardRow(w, width, theme.canvasBg, cardBg, 2, rail));
			}
			if (summary.compactPath) {
				for (const w of wrapLine(paintFg(`Path: ${summary.compactPath}`, theme.textMuted), cardInnerW)) {
					out.push(paintCardRow(w, width, theme.canvasBg, cardBg, 2, rail));
				}
			}
		}
	}

	if (!row.steered && ts) {
		out.push(paintCardRow(paintFg(ts, theme.textMuted), width, theme.canvasBg, cardBg, 2, rail));
	}

	out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
	return out;
}

/**
 * Assistant prose padded 5 columns left (`2` outer margin + `3` inner align) so text
 * aligns cleanly with user message text above it.
 */
function renderAssistantRow(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	timestampStage = 0,
	animationTimeMs = 0,
): string[] {
	const safe = sanitizeTranscriptText(row.content).trim();
	if (!safe && row.status !== "live") return [];
	const innerW = Math.max(12, width - 7);
	const pulseOn = Math.floor(animationTimeMs / 450) % 2 === 0;
	const cursor = row.status === "live" ? paintFg(pulseOn ? "▍" : "▎", theme.accentPrimary) : undefined;
	if (!safe && cursor) {
		return [paintSurfaceBand(`     ${cursor}`, width, theme.canvasBg)];
	}
	const body = safe ? renderTui3Markdown(safe, innerW, theme, cursor) : [];
	const padded = body.map((line) =>
		paintSurfaceBand(`     ${line}`, width, theme.canvasBg),
	);
	if (timestampStage > 0 && row.createdAt !== undefined && padded.length > 0) {
		const ts = formatMessageTimestamp(row.createdAt, timestampStage >= 1, timestampStage >= 2);
		if (ts) {
			padded.unshift(paintSurfaceBand(`     ${paintFg(ts, theme.textDim)}`, width, theme.canvasBg));
		}
	}
	return padded;
}

/** Compact phase accent for the narration header: investigation reads as a
 *  question, implementation as primary work, verification/finalization as
 *  success, and recovery as an error. */
function activityPhaseAccent(phase: ActivityPhase, theme: Tui3Theme): string {
	switch (phase) {
		case "investigating":
			return theme.accentSecondary;
		case "implementing":
			return theme.accentPrimary;
		case "verifying":
		case "finalizing":
			return theme.accentSuccess;
		case "recovering":
			return theme.accentError;
	}
}

function renderActivityRow(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
): string[] {
	const text = sanitizeTranscriptText(row.content).trim();
	if (!text) return [];
	const lines = text.split("\n").filter((line) => line.trim().length > 0);
	if (lines.length === 0) return [];
	const phase = row.phase;
	const quiet = row.importance === "quiet" || !phase;
	if (quiet) {
		const bodyWidth = Math.max(1, width - 7);
		const out: string[] = [];
		lines.forEach((ln, lineIdx) => {
			const wrapped = wrapLine(renderTui3InlineMarkdown(ln, theme, theme.textSecondary), bodyWidth);
			wrapped.forEach((w, wrapIdx) => {
				const lead = lineIdx === 0 && wrapIdx === 0 ? `     ${paintFg("•", theme.accentSecondary)} ` : "       ";
				out.push(paintSurfaceBand(`${lead}${w}`, width, theme.canvasBg));
			});
		});
		return out;
	}
	const accent = activityPhaseAccent(phase, theme);
	const header = `     ${paintFgBold("●", accent)} ${paintFgBold(activityPhaseVerb(phase), theme.textPrimary)}`;
	const narration = lines.join(" ").replace(/\s+/g, " ").trim();
	const bodyWidth = Math.max(8, width - 7);
	const wrapped = wrapLine(renderTui3InlineMarkdown(narration, theme, theme.textSecondary), bodyWidth);
	return [
		paintSurfaceBand(header, width, theme.canvasBg),
		...wrapped.map((w, idx) =>
			paintSurfaceBand(`${idx === 0 ? "     └ " : "       "}${w}`, width, theme.canvasBg),
		),
	];
}

const FLEET_SEAL_PREFIXES = ["● ⚡", "● 🐣", "● 🚀", "● 👾"] as const;
const SECTION_CARD_PREFIXES = ["─── verification", "※ recap:"] as const;

function renderWireSystemCard(
	safe: string,
	width: number,
	theme: Tui3Theme,
): string[] | null {
	const parsed = parseWireSystemMessage(safe);
	if (!parsed) return null;
	const colors = wireMessageColors(theme.mode);

	const rail = { char: "▎", fg: colors.accent, padLeft: 2 };
	const cardBg = theme.panelBg;
	const innerW = Math.max(12, width - 8);
	const cardTheme: Tui3Theme = {
		...theme,
		canvasBg: cardBg,
		textPrimary: colors.body,
		textSecondary: colors.body,
		accentPrimary: colors.accent,
		accentSecondary: colors.accent,
		inlineCodeFg: colors.accent,
	};
	const out: string[] = [
		paintCardRow("", width, theme.canvasBg, cardBg, 2, rail),
		...wrapLine(`${paintFgBold("⚠ wire", colors.accent)} ${paintFg(`· ${parsed.headerTag}`, colors.accent)}`, innerW).map((w) =>
			paintCardRow(w, width, theme.canvasBg, cardBg, 2, rail),
		),
	];

	if (parsed.bodyText) {
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		for (const line of renderTui3Markdown(parsed.bodyText, innerW, cardTheme)) {
			out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
		}
	}

	if (parsed.noteText) {
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		for (const noteLn of parsed.noteText.split("\n")) {
			if (!noteLn.trim()) continue;
			for (const w of wrapLine(paintFg(noteLn, colors.note), innerW)) {
				out.push(paintCardRow(w, width, theme.canvasBg, cardBg, 2, rail));
			}
		}
	}

	out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
	return out;
}

function renderSystemRow(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
): string[] {
	const safe = sanitizeTranscriptText(row.content).trim();
	if (!safe) return [];
	const display = formatUserDisplayText(safe);
	if (display.isReminderOnly) {
		const badge =
			display.hiddenLines > 0
				? ` ${paintFg(`(+${display.hiddenLines} lines)`, theme.textDim)}`
				: "";
		const summary = `${paintFg("↳ reminder", theme.accentSecondary)} ${paintFg(display.text, theme.textMuted)}${badge}`;
		return wrapLine(summary, Math.max(12, width - 7)).map((w, idx) =>
			paintSurfaceBand(`${idx === 0 ? "     " : "       "}${w}`, width, theme.canvasBg),
		);
	}
	if (safe.startsWith("[wire ")) {
		const wireCard = renderWireSystemCard(safe, width, theme);
		if (wireCard) return wireCard;
	}
	if (FLEET_SEAL_PREFIXES.some((p) => safe.startsWith(p))) {
		const rail = { char: "▎", fg: theme.accentPrimary, padLeft: 2 };
		const innerW = Math.max(1, width - 8);
		const out: string[] = [paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail)];
		for (const ln of safe.split("\n")) {
			if (!ln.trim()) {
				out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
				continue;
			}
			const trimmed = ln.trimStart();
			const indent = " ".repeat(ln.length - trimmed.length);
			let styled = paintFg(trimmed, theme.textSecondary);
			if (trimmed.startsWith("●")) styled = paintFgBold(trimmed, theme.accentPrimary);
			else if (trimmed.startsWith("✓")) styled = paintFg(trimmed, theme.accentSuccess);
			else if (trimmed.startsWith("✗")) styled = paintFg(trimmed, theme.accentError);
			for (const w of wrapLine(`${indent}${styled}`, innerW)) {
				out.push(paintCardRow(w, width, theme.canvasBg, theme.panelBg, 2, rail));
			}
		}
		out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
		return out;
	}
	if (safe.startsWith("※ recap:")) {
		return [];
	}
	if (SECTION_CARD_PREFIXES.some((p) => safe.startsWith(p))) {
		const rail = { char: "▎", fg: theme.accentWarning, padLeft: 2 };
		const innerW = Math.max(1, width - 8);
		const lines = safe.split("\n");
		lines[0] = (lines[0] ?? "").replace(/^───\s+/, "").replace(/\s+───\s*$/, "");
		const out: string[] = [paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail)];
		lines.forEach((ln, idx) => {
			if (!ln.trim()) {
				out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
				return;
			}
			const fg = idx === 0 ? paintFgBold(ln, theme.accentWarning) : renderTui3InlineMarkdown(ln, theme, theme.textSecondary);
			for (const w of wrapLine(fg, innerW)) {
				out.push(paintCardRow(w, width, theme.canvasBg, theme.panelBg, 2, rail));
			}
		});
		out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
		return out;
	}
	if (row.status === "error") {
		const rail = { char: "▎", fg: theme.accentError, padLeft: 2 };
		const innerW = Math.max(1, width - 8);
		const out: string[] = [paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail)];
		for (const ln of safe.split("\n")) {
			if (!ln.trim()) {
				out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
				continue;
			}
			for (const w of wrapLine(paintFg(ln, theme.textMuted), innerW)) {
				out.push(paintCardRow(w, width, theme.canvasBg, theme.panelBg, 2, rail));
			}
		}
		out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
		return out;
	}
	const out: string[] = [];
	const innerW = Math.max(12, width - 7);
	for (const ln of safe.split("\n")) {
		if (!ln.trim()) {
			out.push(paintSurfaceBand("", width, theme.canvasBg));
			continue;
		}
		for (const w of wrapLine(paintFg(ln, theme.textMuted), innerW)) {
			out.push(paintSurfaceBand(`     ${w}`, width, theme.canvasBg));
		}
	}
	return out;
}

export function renderTui3Row(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	timestampStage = 0,
	animationTimeMs = 0,
	hovered = false,
): string[] {
	if (row.planItems && row.planItems.length > 0) {
		return renderTui3ToolRow(row, width, theme, hovered);
	}
	switch (row.kind) {
		case "user":
			return renderUserRow(row, width, theme, timestampStage, hovered);
		case "assistant":
			return renderAssistantRow(row, width, theme, timestampStage, animationTimeMs);
		case "thinking":
			return renderTui3Thinking(row, width, theme, animationTimeMs);
		case "activity":
			return renderActivityRow(row, width, theme);
		case "tool":
			return renderTui3ToolRow(row, width, theme, hovered, animationTimeMs);
		case "system":
		default:
			return renderSystemRow(row, width, theme);
	}
}

interface CachedRowEntry {
	key: string;
	lines: string[];
}

/**
 * Immutable row cache keyed on row revision, dimensions, fold state, and theme.
 * Keeps 60 FPS animation ticks fast by never re-rendering static history rows.
 */
export class Tui3TranscriptCache {
	private cache = new Map<string, CachedRowEntry>();
	private activeKeys = new Set<string>();

	beginFrame(): void {
		this.activeKeys.clear();
	}

	render(
		row: TranscriptRow,
		width: number,
		theme: Tui3Theme,
		timestampStage: number,
		animationTimeMs: number,
		hovered: boolean,
	): string[] {
		if (row.status === "live" || hovered) {
			return renderTui3Row(row, width, theme, timestampStage, animationTimeMs, hovered);
		}
		const groupSig = row.group
			? `${row.group.length}:${row.group.map((g) => `${g.status}:${g.diff?.length ?? 0}:${g.summary ?? ""}:${g.durationMs ?? 0}:${g.output?.length ?? 0}`).join(",")}`
			: "";
		const key = `${row.id}|${row.revision}|${row.status}|${row.collapsed ?? ""}|${width}|${theme.name}|${timestampStage}|${groupSig}`;
		this.activeKeys.add(row.id);
		const hit = this.cache.get(row.id);
		if (hit && hit.key === key) return hit.lines;
		const lines = renderTui3Row(row, width, theme, timestampStage, animationTimeMs, false);
		this.cache.set(row.id, { key, lines });
		return lines;
	}

	endFrame(): void {
		if (this.cache.size <= 400) return;
		for (const id of this.cache.keys()) {
			if (!this.activeKeys.has(id)) {
				this.cache.delete(id);
			}
		}
	}

	clear(): void {
		this.cache.clear();
	}
}

/** Compute vertical breathing space between adjacent TUI3 transcript rows. */
export function needsSpacingBeforeRow(prev: TranscriptRow | undefined, curr: TranscriptRow): boolean {
	if (!prev) return false;
	if (isInlineToolRow(prev) && isInlineToolRow(curr)) return false;
	if (curr.kind === "user") return true;
	if (prev.kind === "user") return true;
	if (prev.kind === "thinking" || curr.kind === "thinking") return true;
	if (prev.kind === "tool" || curr.kind === "tool") return true;
	return false;
}
