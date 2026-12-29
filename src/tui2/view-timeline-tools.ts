/**
 * Compact & expanded tool row rendering, diff blocks, raw output tails,
 * and file-ownership trees for the TUI2 timeline.
 */

import { stripVTControlCharacters } from "node:util";
import { inspectVerb } from "../agent/activity.ts";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { ansiVisibleWidth, buildSyntaxTheme } from "./markdown.ts";
import type { FileOwnershipSummary, HunkOwnership } from "./ownership.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import { humanArgHint } from "./shared/reducer.ts";
import { colorToAnsi, diffAddBg, diffAddFg, diffRemoveBg, type Theme } from "./shared/theme.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { highlightShellCommand, highlightToLines } from "./syntax-highlight.ts";
import { truncateAnsi } from "./view-chrome.ts";
import { durationSuffix, ledgerSurfaceLines, studioCardLines, zenMarginLines } from "./view-surfaces.ts";
import {
	type ActivityKind,
	activityColor,
	activityCountsLine,
	activityDetailLabel,
	activityKind,
	editStatFragment,
	isBinarySample,
	mcpDisplayName,
	parseDiffCounts,
	sanitizeTextLine,
	toolOutputColor,
} from "./view-timeline-activity.ts";

const TOOL_RESULT_LINE_LIMIT = 6;
const DIFF_INLINE_MAX = 16;
const TOOL_OUTPUT_PREVIEW_LINES = 5;
const TOOL_OUTPUT_MAX_LINES = 12;

export function toolResultLines(row: TranscriptRow, width: number, theme: Theme): string[] {
	if (!row.content.trim()) return [];
	const raw = row.content
		.replace(/\r/g, "")
		.split("\n", TOOL_RESULT_LINE_LIMIT + 1)
		.map(stripVTControlCharacters);
	if (isBinarySample(raw)) {
		const color = row.status === "error" ? theme.toolError : theme.system;
		return wrapLine(paint("  [binary/non-printable output suppressed]", color), width);
	}
	const safe = raw.map(sanitizeTextLine);
	const truncated = safe.length > TOOL_RESULT_LINE_LIMIT;
	const visible = safe.slice(0, TOOL_RESULT_LINE_LIMIT);
	if (truncated) visible[visible.length - 1] = "… more output";
	const color = row.status === "error" ? theme.toolError : theme.system;
	return visible.flatMap((line) => wrapLine(paint(`  ${line}`, toolOutputColor(line, color)), width));
}

function toolDiffLines(row: TranscriptRow, width: number, theme: Theme): string[] {
	if (!row.diff) return [];
	const raw = row.diff.split("\n").map(sanitizeTextLine);
	const cap = row.collapsed === false ? 60 : DIFF_INLINE_MAX;
	const visible = raw.slice(0, cap);
	if (raw.length > cap) visible.push(`… ${raw.length - cap} more diff lines`);
	const out: string[] = [];
	let oldNo = 0;
	let newNo = 0;
	const numColor = theme.toolMeta ?? theme.system;
	for (const line of visible) {
		const add = line.startsWith("+");
		const remove = line.startsWith("-");
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			oldNo = parseInt(hunk[1]!, 10);
			newNo = parseInt(hunk[2]!, 10);
			continue;
		}
		if (line.startsWith("…")) {
			out.push(...wrapLine(paint(line, numColor), width));
			continue;
		}
		let lineNo = "";
		if (oldNo || newNo) {
			if (remove) lineNo = String(oldNo++);
			else if (add) lineNo = String(newNo++);
			else {
				lineNo = String(newNo);
				oldNo++;
				newNo++;
			}
		}
		const gutterPlain = lineNo ? `${lineNo.padStart(4)} ` : "";
		const gutter = gutterPlain ? `\x1b[2m${gutterPlain}\x1b[22m` : "";
		const sign = add ? "+" : remove ? "-" : " ";
		const body = add || remove ? line.slice(1) : line;
		let fg: string;
		let bg = "";
		if (add) {
			fg = theme.toolDiffAdded ?? diffAddFg(theme);
			bg = colorToAnsi(theme.diffAddBg ?? diffAddBg(theme), true);
		} else if (remove) {
			fg = theme.toolDiffRemoved ?? theme.toolError;
			bg = colorToAnsi(theme.diffRemoveBg ?? diffRemoveBg(theme), true);
		} else {
			fg = theme.toolDiffContext ?? theme.system;
		}
		const prefixW = gutterPlain.length + 1;
		const bodyW = Math.max(1, width - prefixW);
		const wrappedBodies = wrapLine(paint(body, fg), bodyW);
		if (wrappedBodies.length === 0) wrappedBodies.push("");
		const contGutter = " ".repeat(prefixW);
		for (let wi = 0; wi < wrappedBodies.length; wi++) {
			const headPrefix = wi === 0 ? `${gutter}${paint(sign, fg)}` : contGutter;
			const paintedLine = `${headPrefix}${wrappedBodies[wi]!}`;
			if (bg) {
				const keepBg = paintedLine.split(RESET).join(`${RESET}${bg}`);
				const visibleW = ansiVisibleWidth(paintedLine);
				out.push(`${bg}${keepBg}${" ".repeat(Math.max(0, width - visibleW))}${RESET}`);
			} else {
				out.push(paintedLine);
			}
		}
	}
	return out;
}

function timelineMark(
	status: "live" | "complete" | "error",
	kind: ActivityKind,
	theme: Theme,
): string {
	return paintBold("●", activityColor(kind, status, theme));
}

function groupTitle(group: NonNullable<TranscriptRow["group"]>): string {
	if (group.every((e) => e.name === "Read")) return "Reading files";
	if (group.every((e) => e.name === "Grep" || e.name === "Glob")) return "Searching";
	if (group.every((e) => e.name === "LS")) return "Listing";
	if (group.every((e) => e.name === "WebSearch" || e.name === "WebFetch")) return "Search web";
	return inspectVerb();
}

function timelineActionText(row: TranscriptRow, theme: Theme): string {
	const name = row.name ?? "tool";
	const kind = activityKind(name);
	const preview = row.preview?.trim() ?? "";
	const actorPrefix = row.actor
		? `${paintBold(row.actor, theme.toolName ?? theme.assistant)} ${paint("·", theme.system)} `
		: "";
	const mcp = mcpDisplayName(name);
	if (mcp) {
		const labelColor = row.status === "error" ? theme.toolError : theme.assistant;
		const hint = humanArgHint(preview);
		return `${actorPrefix}${paintBold(mcp, labelColor)}${hint ? ` ${paint(hint, theme.system)}` : ""}`;
	}
	const labelText =
		row.activityPhase === "verify"
			? "Verified"
			: activityDetailLabel(kind === "edit" ? (name === "Write" ? "Write" : "Edit") : name);
	const isSearchTool = name === "Grep" || name === "Glob" || name === "WebSearch";
	const verbColor = row.status === "error" ? theme.toolError : isSearchTool ? (theme.toolName ?? theme.header) : (theme.toolTitle ?? theme.assistant);
	const targetColor = theme.toolTarget ?? theme.question;
	const label = paint(labelText, verbColor);
	const rangeMatch = preview.match(/^(.*?):(\d+(?:-\d+)?)$/);
	if ((name === "Read" || kind === "edit") && rangeMatch) {
		return `${actorPrefix}${label} ${paint(rangeMatch[1]!, targetColor)}${paint(`:${rangeMatch[2]}`, theme.toolRange ?? theme.permission)}`;
	}
	const rawDisplay = preview.startsWith("{") ? humanArgHint(preview) : preview;
	const display = isSearchTool && rawDisplay.length > 52 ? `${rawDisplay.slice(0, 51)}…` : rawDisplay;
	const target =
		display && display !== labelText
			? name === "Bash" && (theme.name === "aurora" || theme.name === "graphite")
				? highlightShellCommand(display, theme)
				: paint(display, targetColor)
			: "";
	return `${actorPrefix}${label}${target ? ` ${target}` : ""}`;
}

function timelineMetaText(row: TranscriptRow, theme: Theme): string {
	if (row.status === "error" || row.status === "live") return "";
	const kind = activityKind(row.name);
	if (kind === "edit") {
		if (row.name === "Write" && (!row.diff || !row.diff.trim())) {
			const n = row.content?.trim() ? row.content.replace(/\n+$/, "").split("\n").length : 0;
			return n > 0 ? paint(`${n} line${n === 1 ? "" : "s"}`, theme.toolMeta ?? theme.system) : "";
		}
		return editStatFragment(parseDiffCounts(row.diff), theme);
	}
	if (kind === "verify") {
		const m = row.content.match(/(\d+)\s*(?:passed|pass)/i);
		if (m) return paint(`${m[1]} passed`, theme.toolOk);
		return paint("passed", theme.toolOk);
	}
	if (row.name === "Grep" || row.name === "Glob") {
		const mm = row.content.match(/(\d+)\s*(?:match|matches|result|results|file|files)/i);
		if (mm) return paint(`${mm[1]} match${mm[1] === "1" ? "" : "es"}`, theme.toolMeta ?? theme.system);
	}
	if (row.name === "Bash" || kind === "command") {
		const raw = row.content
			? row.content.replace(/\r/g, "").split("\n").filter((l) => l.trim().length > 0)
			: [];
		const n = raw.length;
		const lineLabel = n > 1 ? `${n} lines` : n === 1 ? "1 line" : "";
		const dur = durationSuffix(row.durationMs);
		if (lineLabel && dur) return paint(`${lineLabel} · ${dur}`, theme.toolMeta ?? theme.system);
		if (lineLabel) return paint(lineLabel, theme.toolMeta ?? theme.system);
		return dur ? paint(dur, theme.system) : "";
	}
	return paint(durationSuffix(row.durationMs), theme.system);
}

function keyLabelExpand(): string {
	return "ctrl+o";
}

function toolRawOutputLines(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	collapsed: boolean,
	highlightOnly = false,
): string[] {
	const outputC: string | undefined =
		row.status === "error" ? theme.toolError : (theme.toolMeta ?? theme.system);
	const mutedC = theme.toolMeta ?? theme.system;
	const raw = row.content
		.replace(/\r/g, "")
		.split("\n")
		.map(stripVTControlCharacters)
		.filter((l) => l.length > 0);
	if (raw.length === 0) return [];
	if (isBinarySample(raw)) {
		return [
			"",
			...wrapLine(
				paint(
					`[${raw.length} line${raw.length === 1 ? "" : "s"} of binary/non-printable output suppressed]`,
					mutedC,
				),
				width,
			),
		];
	}
	const cleaned = raw.map(sanitizeTextLine);
	const cap = collapsed ? TOOL_OUTPUT_PREVIEW_LINES : TOOL_OUTPUT_MAX_LINES;
	if (collapsed && cleaned.length > cap) {
		const diagnostic = cleaned.find((line) => /^(warning|error|fatal):/i.test(line.trim()));
		if (diagnostic && cleaned.some((line) => /^usage:/i.test(line.trim()))) {
			return [
				"",
				truncateAnsi(paint(diagnostic, outputC), width),
				truncateAnsi(paint(`${keyLabelExpand()} · ${cleaned.length - 1} more lines`, mutedC), width),
			];
		}
	}
	const tail = cleaned.slice(-cap);
	const hidden = cleaned.length - tail.length;
	const out: string[] = [""];
	if (hidden > 0) {
		const hint = `... (${hidden} line${hidden === 1 ? "" : "s"}, ${keyLabelExpand()} to expand)`;
		out.push(...wrapLine(paint(hint, mutedC), width));
	}
	for (const l of tail) {
		if (highlightOnly) {
			const hlTheme = buildSyntaxTheme(theme);
			const hl = hlTheme ? highlightToLines(l, "bash", hlTheme).join("\n") : "";
			if (hl && /\x1b\[/.test(hl)) {
				out.push(...wrapLine(hl, width));
				continue;
			}
		}
		out.push(...wrapLine(paint(l, toolOutputColor(l, outputC)), width));
	}
	return out;
}

/** Compact activity-timeline renderer for a completed/live tool row. */
export function renderTimelineToolRow(
	row: TranscriptRow,
	width: number,
	theme: Theme,
	hovered = false,
): string[] {
	const isLedger = theme.presentation === "ledger";
	const isZen = theme.presentation === "zen";
	const isStudio = theme.presentation === "studio";
	const zenCols = isZen && width >= 48 ? 10 : isZen ? 5 : 0;
	const inner = isStudio
		? Math.max(1, width - 4)
		: isLedger
			? Math.max(1, width - 3)
			: isZen
				? Math.max(1, width - zenCols)
				: Math.max(1, width);
	const wrapCard = (lines: string[]): string[] => {
		const isErr = row.status === "error";
		const isLive = row.status === "live";
		if (isStudio) {
			const recBg = theme.recessedBg ?? theme.diffBg;
			const titleColor = isErr ? theme.toolError : isLive ? theme.toolRunning : theme.toolOk;
			const titleText =
				row.group && row.group.length > 0 ? `TOOLS (${row.group.length})` : `TOOL · ${row.name ?? "Tool"}`;
			return studioCardLines(
				lines,
				width,
				theme,
				recBg,
				titleText,
				titleColor,
				theme.hairline ?? theme.markdown.border,
			);
		}
		if (isZen) {
			const labelColor = isErr
				? theme.toolError
				: isLive
					? theme.toolRunning
					: (theme.composerHint ?? theme.system);
			return zenMarginLines(lines, width, theme, "TOOL", labelColor);
		}
		if (!isLedger) return lines;
		const recBg = theme.recessedBg ?? theme.diffBg;
		const railChar = isErr || isLive ? "▌" : "│";
		const groupHasEdit = row.activityPhase === "edit" || row.activityPhase === "verify";
		const singleKind = activityKind(row.name);
		const railColor = isErr
			? theme.toolError
			: isLive
				? theme.toolRunning
				: groupHasEdit || (!row.group && (singleKind === "edit" || singleKind === "verify"))
					? theme.toolOk
					: (theme.toolTarget ?? theme.header);
		return ledgerSurfaceLines(lines, width, theme, recBg, railChar, railColor, 1);
	};

	const out: string[] = [];
	if (row.group && row.group.length > 0) {
		const expanded = row.collapsed === false;
		const phaseKind: ActivityKind =
			row.activityPhase === "edit"
				? "edit"
				: row.activityPhase === "verify"
					? "verify"
					: row.activityPhase === "wait"
						? "warning"
						: row.activityPhase === "run"
							? "command"
							: "inspect";
		const mark = timelineMark(row.status, phaseKind, theme);
		const title = paintBold(row.activityTitle ?? groupTitle(row.group), theme.assistant);
		const chevron = expanded ? paint(" ▾", theme.system) : paint(" ▸", theme.system);
		out.push(...wrapLine(`${mark} ${title}${chevron}`, inner));
		const counts = activityCountsLine(row, theme);
		if (counts) out.push(...wrapLine(`  ${counts}`, inner));
		if (expanded) {
			for (let i = 0; i < row.group.length; i++) {
				const e = row.group[i]!;
				const branch = i === row.group.length - 1 ? "└─" : "├─";
				const isMemberSearch = e.name === "Grep" || e.name === "Glob" || e.name === "WebSearch";
				const labelPart =
					e.name === "Bash"
						? paintBold("$", theme.toolTarget ?? theme.toolName ?? theme.assistant)
						: paintBold(activityDetailLabel(e.name), theme.toolName ?? theme.assistant);
				const memberPreview = isMemberSearch && e.preview && e.preview.length > 52 ? `${e.preview.slice(0, 51)}…` : e.preview;
				const previewPart = memberPreview
					? ` ${
							e.name === "Bash" && (theme.name === "aurora" || theme.name === "graphite")
								? highlightShellCommand(memberPreview, theme)
								: paint(memberPreview, isMemberSearch ? (theme.toolTarget ?? theme.question) : theme.system)
						}`
					: "";
				out.push(...wrapLine(`  ${paint(branch, theme.system)} ${labelPart}${previewPart}`, inner));
				if (e.diff && e.diff.trim()) {
					const member: TranscriptRow = { ...row, diff: e.diff };
					out.push(...toolDiffLines(member, Math.max(1, inner - 4), theme));
				}
			}
		}
		return wrapCard(out);
	}

	const kind = activityKind(row.name);
	const content: string[] = [];
	const marker = row.status === "error" ? "✗" : "●";
	const markColor =
		row.status === "error"
			? theme.toolError
			: row.status === "live"
				? theme.system
				: activityColor(kind, "complete", theme);
	const action = `${paintBold(marker, markColor)} ${timelineActionText(row, theme)}`;
	const meta = timelineMetaText(row, theme);
	if (isLedger && meta && ansiVisibleWidth(action) + ansiVisibleWidth(meta) + 2 <= inner) {
		const gap = Math.max(2, inner - ansiVisibleWidth(action) - ansiVisibleWidth(meta));
		content.push(`${action}${" ".repeat(gap)}${meta}`);
	} else {
		content.push(...wrapLine(meta ? `${action}  ${meta}` : action, inner));
	}
	if (row.status === "error") {
		if (row.content.trim()) {
			content.push(...toolRawOutputLines(row, inner, theme, row.collapsed !== false, hovered));
		}
		return wrapCard(content);
	}
	if (kind === "edit" && row.ownership) {
		const summary = row.ownership as unknown as FileOwnershipSummary;
		if (row.collapsed !== false) {
			content.push(...wrapLine(`  ${ownershipCountsLine(summary, theme)}`, inner));
			if (summary.targetConflict) {
				const c = summary.targetConflict;
				const who = c.peerId ? ` · ${c.peerId}` : "";
				content.push(
					...wrapLine(
						paint(`  └─ ${c.label ?? `line ${c.startLine}`} is active peer work${who}`, theme.toolError),
						inner,
					),
				);
			}
		} else {
			content.push("", ...renderOwnershipTree(summary, inner, theme));
		}
	}
	if (kind === "edit" && row.collapsed !== true && row.diff) {
		content.push(...toolDiffLines(row, inner, theme));
	}
	const discoverySummarised =
		row.collapsed !== false && ["Read", "Grep", "Glob", "LS"].includes(row.name ?? "");
	if (kind !== "edit" && row.content.trim() && !discoverySummarised) {
		content.push(...toolRawOutputLines(row, inner, theme, row.collapsed !== false, hovered));
	}
	return wrapCard(content);
}

/** One compact `N mine · M peer hunks · <lock/conflict>` counts line. */
export function ownershipCountsLine(
	summary: FileOwnershipSummary,
	theme: Theme,
): string {
	const parts: string[] = [];
	if (summary.mine.length > 0) parts.push(paint(`${summary.mine.length} mine`, theme.toolOk));
	if (summary.peers.length > 0) {
		parts.push(
			paint(
				`${summary.peers.length} peer hunk${summary.peers.length === 1 ? "" : "s"}`,
				theme.goal ?? theme.header,
			),
		);
	}
	if (summary.unknown.length > 0) {
		parts.push(paint(`${summary.unknown.length} local hunks · ownership unknown`, theme.permission));
	}
	if (summary.targetConflict) {
		parts.push(paint("target conflict", theme.toolError));
	} else if (summary.peers.length > 0) {
		parts.push(paint("no target conflict", theme.system));
	}
	if (summary.lock.state === "peer") {
		parts.push(paint(`lock: ${summary.lock.holder ?? "peer"}`, theme.goal ?? theme.header));
	} else if (summary.lock.state === "mine") {
		parts.push(paint("lock: mine", theme.toolOk));
	} else if (summary.lock.state === "free") {
		parts.push(paint("lock free", theme.system));
	}
	return parts.join(paint(" · ", theme.system));
}

/** Expanded MINE / PEER·id / UNKNOWN trees. */
export function renderOwnershipTree(
	summary: FileOwnershipSummary,
	width: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
	const section = (title: string, color: string | undefined, hunks: HunkOwnership[]) => {
		if (hunks.length === 0) return;
		if (out.length > 0) out.push("");
		out.push(...wrapLine(`  ${paintBold(title, color)}`, width));
		for (let i = 0; i < hunks.length; i++) {
			const h = hunks[i]!;
			const branch = i === hunks.length - 1 ? "└─" : "├─";
			const add = h.additions > 0 ? paint(`+${h.additions}`, theme.toolOk) : "";
			const del = h.deletions > 0 ? paint(`-${h.deletions}`, theme.toolError) : "";
			const stat = [add, del].filter(Boolean).join(" ") || paint(`@${h.startLine}`, theme.system);
			const label = h.label ?? `line ${h.startLine}`;
			const conflict = summary.targetConflict === h ? paint("  ← conflict", theme.toolError) : "";
			out.push(
				...wrapLine(
					`  ${paint(branch, theme.system)} ${stat}  ${paint(label, theme.system)}${conflict}`,
					width,
				),
			);
		}
	};
	section("MINE", theme.toolOk, summary.mine);
	for (const peerId of [...new Set(summary.peers.map((h) => h.peerId ?? "peer"))]) {
		section(
			`PEER · ${peerId}`,
			theme.goal ?? theme.header,
			summary.peers.filter((h) => (h.peerId ?? "peer") === peerId),
		);
	}
	section("UNKNOWN", theme.permission, summary.unknown);
	return out;
}

/** Full ownership block for an activity/edit row. */
export function renderOwnershipBlock(
	summary: FileOwnershipSummary,
	width: number,
	theme: Theme,
	opts: { collapsed?: boolean; heading?: boolean } = {},
): string[] {
	const { collapsed = true, heading = true } = opts;
	const out: string[] = [];
	if (heading) {
		const conflict = !!summary.targetConflict;
		const mark = paintBold("●", conflict ? theme.toolError : theme.question);
		const title = paintBold("Checking file ownership", theme.assistant);
		const chevron = collapsed ? paint(" ▸", theme.system) : paint(" ▾", theme.system);
		const status = conflict ? paint("  conflict", theme.toolError) : "";
		out.push(...wrapLine(`${mark} ${title}${chevron}${status}`, width));
	}
	out.push(...wrapLine(`  ${ownershipCountsLine(summary, theme)}`, width));
	if (summary.targetConflict) {
		const c = summary.targetConflict;
		const who = c.peerId ? ` · ${c.peerId}` : "";
		out.push(
			...wrapLine(
				paint(`  └─ ${c.label ?? `line ${c.startLine}`} owned by peer${who}`, theme.toolError),
				width,
			),
		);
	}
	if (!collapsed) {
		if (out.length > 0) out.push("");
		out.push(...renderOwnershipTree(summary, width, theme));
	}
	return out;
}

/** Plain-text shape of a tool-call line. Hover only highlights these. */
export function isToolCallLine(plain: string): boolean {
	return /^(?:[│▌] |\s*TOOL\s+|\s{10})?(?:[●✗] \S|\s*[├└]─ \S)/.test(plain);
}
