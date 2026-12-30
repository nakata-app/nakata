import { resolveTerminalCarriageReturns, type TranscriptRow } from "../interactive-core/turn-state.ts";
import { wrapLine } from "../tui2/shared/wrap-line.ts";
import { humanArgHint, parseDiffCounts } from "../tui2/view.ts";
import type { FleetGroupView } from "../tui2/view-state.ts";
import {
	paintCardRow,
	paintFg,
	paintFgBold,
	paintSurfaceBand,
	sanitizeSurfaceText,
	visibleWidth,
	wrapStyledSpans,
} from "./ansi-compose.ts";
import {
	detectDiffLanguage,
	extractDiffFilePath,
	highlightBlockToSpanLines,
	renderTui3InlineDiff,
	resolveRandomDiffMode,
} from "./diff-engine.ts";
import type { Tui3Theme } from "./theme.ts";

const INLINE_TOOL_NAMES = new Set(["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch"]);
const SEARCH_TOOL_NAMES = new Set(["Grep", "Glob", "WebSearch"]);
const EDIT_TOOL_NAMES = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "ApplyPatch", "apply_patch"]);
const COMPACT_SEARCH_MAX_COLS = 52;
const SHELL_TOKEN_RE =
	/\s+|#[^\n]*|'[^']*(?:'|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|&&|\|\||[;|&()<>]|(?:\\[\s\S]|[^\s'";|&()<>])+/g;

function compactSingleLine(raw: string, maxCols: number): string {
	const clean = sanitizeSurfaceText(raw).replace(/\n+/g, " ").replace(/\s{2,}/g, " ").trim();
	if (!clean || maxCols <= 0) return "";
	if (visibleWidth(clean) <= maxCols) return clean;
	if (maxCols === 1) return "…";
	let out = "";
	let cols = 0;
	for (const ch of clean) {
		const w = visibleWidth(ch);
		if (cols + w > maxCols - 1) break;
		out += ch;
		cols += w;
	}
	return `${out.trimEnd()}…`;
}

/** Paint shell commands without red accents so only failed calls signal errors. */
function paintShellCommand(command: string, theme: Tui3Theme): string {
	const clean = sanitizeSurfaceText(command);
	const tokens = clean.match(SHELL_TOKEN_RE);
	if (!tokens) return paintFg(clean, theme.textPrimary);
	let expectCommand = true;
	let wordBoundary = true;
	let redirectTarget = false;
	let assignmentValue = false;
	return tokens
		.map((token) => {
			if (/^\s/.test(token)) {
				if (token.includes("\n")) expectCommand = true;
				wordBoundary = true;
				assignmentValue = false;
				return token;
			}
			if (token.startsWith("#") && wordBoundary) return paintFg(token, theme.syntax.comment);
			wordBoundary = false;
			if (/^(?:&&|\|\||[;|&()])$/.test(token)) {
				expectCommand = true;
				wordBoundary = true;
				return paintFg(token, theme.syntax.operator);
			}
			if (/^[<>]$/.test(token)) {
				redirectTarget = true;
				return paintFg(token, theme.syntax.operator);
			}
			const assignment = expectCommand && /^([A-Za-z_][A-Za-z0-9_]*=)(.*)$/.exec(token);
			if (assignment) {
				assignmentValue = true;
				return `${paintFg(assignment[1]!, theme.accentSecondary)}${paintFg(assignment[2]!, theme.syntax.string)}`;
			}
			const isPathLike = /^[~/.]|\/./.test(token);
			const color =
				token.startsWith("'") || token.startsWith('"')
					? theme.syntax.string
					: redirectTarget || isPathLike
						? theme.accentSecondary
						: expectCommand
							? theme.syntax.function
							: token.startsWith("-")
								? theme.textMuted
								: theme.textPrimary;
			if (!redirectTarget && !assignmentValue) expectCommand = false;
			redirectTarget = false;
			return paintFg(token, color);
		})
		.join("");
}

function renderGroupedTitle(
	title: string,
	group: readonly NonNullable<TranscriptRow["group"]>[number][],
	theme: Tui3Theme,
	hovered: boolean,
	maxTargetCols: number,
): string {
	const hasSearch = group.some((m) => SEARCH_TOOL_NAMES.has(m.name));
	const m = /^(?:(.*? · ))?(Searching|Searched|Researching|Researched)(?:\s+(.+))?$/.exec(title);
	if (!m) {
		const baseColor = hovered ? theme.textPrimary : hasSearch ? theme.accentPrimary : theme.textMuted;
		return paintFg(title, baseColor);
	}
	const actor = m[1] ? paintFg(m[1], theme.textMuted) : "";
	const verbColor = hovered ? theme.textPrimary : theme.accentPrimary;
	const verb = paintFg(m[2]!, verbColor);
	const rawTarget = m[3]?.trim() ?? "";
	if (!rawTarget) return `${actor}${verb}`;
	const compactTarget = compactSingleLine(rawTarget, Math.max(12, Math.min(COMPACT_SEARCH_MAX_COLS, maxTargetCols)));
	return `${actor}${verb} ${paintFg(compactTarget, theme.accentSecondary)}`;
}

export function isInlineToolRow(row: TranscriptRow): boolean {
	if (row.kind !== "tool") return false;
	if (row.status === "error") return false;
	if (row.group && row.group.length > 0) return row.collapsed !== false;
	return INLINE_TOOL_NAMES.has(row.name ?? "");
}

function durationLabel(ms: number | undefined): string {
	if (!ms || ms < 100) return "";
	if (ms < 1000) return `${ms}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function toolGlyph(name: string | undefined, status: TranscriptRow["status"]): { glyph: string; verb: string } {
	if (status === "error") return { glyph: "✗", verb: name ?? "Tool" };
	switch (name) {
		case "Read":
			return { glyph: "→", verb: "Read" };
		case "Grep":
			return { glyph: "✱", verb: "Grep" };
		case "Glob":
			return { glyph: "✱", verb: "Glob" };
		case "LS":
			return { glyph: "→", verb: "List" };
		case "WebFetch":
			return { glyph: "%", verb: "WebFetch" };
		case "WebSearch":
			return { glyph: "◎", verb: "Web Search" };
		case "Edit":
		case "MultiEdit":
		case "ApplyPatch":
		case "apply_patch":
			return { glyph: "←", verb: "Edit" };
		case "Write":
			return { glyph: "←", verb: "Write" };
		case "Bash":
			return { glyph: "#", verb: "Shell" };
		case "BashOutput":
			return { glyph: "↻", verb: "Bg output" };
		case "KillBash":
			return { glyph: "■", verb: "Stop bg" };
		case "Monitor":
			return { glyph: "◎", verb: "Monitor" };
		case "Task":
			return { glyph: "◉", verb: "Agent" };
		case "Schedule":
			return { glyph: "⏱", verb: "Schedule" };
		case "CronCreate":
			return { glyph: "⏱", verb: "Cron" };
		case "CronList":
			return { glyph: "⏱", verb: "Crons" };
		case "CronDelete":
			return { glyph: "⏱", verb: "Remove cron" };
		case "ScheduleTask":
			return { glyph: "⏱", verb: "Scheduled task" };
		case "ScheduleWakeup":
			return { glyph: "⏱", verb: "Wakeup" };
		default:
			return { glyph: "⚙", verb: name ?? "Tool" };
	}
}

function summarizeDiscoveryResult(row: TranscriptRow): string {
	const text = row.content.trim();
	if (!text) return "";
	const lines = text.split("\n");
	if (row.name === "Read") return `[${lines.length} line${lines.length === 1 ? "" : "s"}]`;
	if (row.name === "Grep" || row.name === "Glob" || row.name === "LS") {
		return `(${lines.length} match${lines.length === 1 ? "" : "es"})`;
	}
	return "";
}

function formatToolTarget(preview: string | undefined): string {
	const line = preview?.trim().split("\n")[0] ?? "";
	if (!line) return "";
	if (line.startsWith("{") || line.startsWith("[")) return humanArgHint(line);
	const target = extractDiffFilePath(preview) ?? line;
	return target.replace(/\bbg_[0-9a-z]+\b/gi, "background");
}

function sanitizeActivityTitle(raw: string): string {
	const cleaned = raw.replace(/\bbg_[0-9a-z]+\b/gi, "background").trim();
	const match = cleaned.match(/^(.*?\s)(\{.*|\[.*)$/);
	if (!match) return cleaned;
	const prefix = match[1]!.trimEnd();
	const hint = humanArgHint(match[2]!);
	return hint ? `${prefix} ${hint}` : prefix;
}

function renderTier1InlineTool(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	hovered: boolean,
): string[] {
	const isSearch = SEARCH_TOOL_NAMES.has(row.name ?? "");
	const fgMain = hovered ? theme.textPrimary : isSearch ? theme.accentPrimary : theme.textMuted;
	const { glyph, verb } = toolGlyph(row.name, row.status);
	const glyphColor =
		row.status === "live"
			? theme.accentSecondary
			: row.status === "error"
				? theme.accentError
				: hovered || isSearch
					? theme.accentPrimary
					: theme.textMuted;
	const rawTarget = formatToolTarget(row.preview);
	const countMeta = summarizeDiscoveryResult(row);
	const innerMax = Math.max(1, width - 9);
	if (isSearch) {
		const overhead =
			visibleWidth(verb) +
			(rawTarget ? 1 : 0) +
			(countMeta ? visibleWidth(countMeta) + 1 : 0);
		const targetBudget = Math.max(10, Math.min(COMPACT_SEARCH_MAX_COLS, innerMax - overhead));
		const compactTarget = rawTarget ? compactSingleLine(rawTarget, targetBudget) : "";
		const targetColor = row.status === "error" ? theme.accentError : theme.accentSecondary;
		const body = `${paintFg(verb, fgMain)}${compactTarget ? ` ${paintFg(compactTarget, targetColor)}` : ""}${countMeta ? ` ${paintFg(countMeta, theme.textDim)}` : ""}`;
		return [
			paintSurfaceBand(`     ${paintFg(glyph, glyphColor)} ${body}`, width, theme.canvasBg),
		];
	}
	const body = `${paintFg(verb, fgMain)}${rawTarget ? ` ${paintFg(rawTarget, hovered ? theme.accentSecondary : fgMain)}` : ""}${countMeta ? ` ${paintFg(countMeta, theme.textDim)}` : ""}`;
	const wrapped = wrapLine(body, innerMax);
	return wrapped.map((w, idx) =>
		paintSurfaceBand(`${idx === 0 ? `     ${paintFg(glyph, glyphColor)} ` : "       "}${w}`, width, theme.canvasBg),
	);
}

function formatToolStatsBadge(
	row: Pick<TranscriptRow, "name" | "preview" | "diff" | "durationMs"> & { content?: string },
	target: string,
	theme: Tui3Theme,
	includeDuration: boolean,
): string {
	const isEdit = EDIT_TOOL_NAMES.has(row.name ?? "");
	const lang = isEdit || row.name === "Read" ? detectDiffLanguage(target || row.preview) : undefined;
	const dur = includeDuration ? durationLabel(row.durationMs) : "";
	const counts = row.diff ? parseDiffCounts(row.diff) : { add: 0, del: 0 };
	const parts: string[] = [];
	if (lang) parts.push(paintFg(lang, theme.textDim));
	if (counts.add > 0) parts.push(paintFgBold(`+${counts.add}`, theme.diffAddSign));
	if (counts.del > 0) parts.push(paintFgBold(`-${counts.del}`, theme.diffDelSign));
	if (!row.diff && (isEdit || row.name === "Read") && row.content && row.content.trim()) {
		const n = row.content.replace(/\r\n/g, "\n").trimEnd().split("\n").length;
		parts.push(paintFg(`${n} line${n === 1 ? "" : "s"}`, theme.textMuted));
	}
	if (dur) parts.push(paintFg(dur, theme.textDim));
	return parts.join(" · ");
}

function alignTitleRows(left: string, right: string, maxWidth: number): string[] {
	if (!right) return wrapLine(left, maxWidth);
	const rightW = visibleWidth(right);
	const gap = maxWidth - visibleWidth(left) - rightW;
	if (gap >= 2) return [`${left}${" ".repeat(gap)}${right}`];
	const wrappedLeft = wrapLine(left, maxWidth);
	const lastIdx = wrappedLeft.length - 1;
	const last = wrappedLeft[lastIdx] ?? "";
	const lastGap = maxWidth - visibleWidth(last) - rightW;
	if (lastGap >= 2) {
		wrappedLeft[lastIdx] = `${last}${" ".repeat(lastGap)}${right}`;
		return wrappedLeft;
	}
	const rightPad = " ".repeat(Math.max(0, maxWidth - rightW));
	return [...wrappedLeft, `${rightPad}${right}`];
}

type GroupMember = NonNullable<TranscriptRow["group"]>[number];

interface CoalescedGroupMember {
	member: GroupMember;
	target: string;
	count: number;
	status: GroupMember["status"];
	totalDurationMs: number;
	summary?: string;
	output?: string;
}

function coalesceGroupMembers(group: readonly GroupMember[]): CoalescedGroupMember[] {
	const out: CoalescedGroupMember[] = [];
	for (const m of group) {
		const target = formatToolTarget(m.preview);
		const hasDiff = Boolean(m.diff && m.diff.trim());
		const prev = out.at(-1);
		if (
			prev &&
			!hasDiff &&
			!(prev.member.diff && prev.member.diff.trim()) &&
			prev.member.name === m.name &&
			prev.target === target
		) {
			prev.member = m;
			prev.count += 1;
			if (m.status === "live") prev.status = "live";
			else if (m.status === "error" && prev.status !== "live") prev.status = "error";
			else if (prev.status !== "error" && prev.status !== "live") prev.status = m.status;
			prev.totalDurationMs += m.durationMs ?? 0;
			if (m.summary) prev.summary = m.summary;
			if (m.output?.trim()) prev.output = m.output;
			continue;
		}
		out.push({
			member: m,
			target,
			count: 1,
			status: m.status,
			totalDurationMs: m.durationMs ?? 0,
			summary: m.summary,
			output: m.output,
		});
	}
	return out;
}

function summaryBadgeColor(summary: string, theme: Tui3Theme): string {
	if (summary === "exit 0") return theme.accentSuccess;
	if (/^(?:exit [1-9]|killed|spawn error)/.test(summary)) return theme.accentError;
	if (summary === "running · output" || /^bg /.test(summary)) return theme.accentSecondary;
	return theme.textMuted;
}

function formatGroupMemberBadge(entry: CoalescedGroupMember, theme: Tui3Theme): string {
	const base = formatToolStatsBadge(entry.member, entry.target, theme, false);
	const parts: string[] = base ? [base] : [];
	if (entry.count > 1) {
		parts.push(paintFg(`×${entry.count}`, theme.textMuted));
	}
	if (entry.summary) {
		parts.push(paintFg(entry.summary, summaryBadgeColor(entry.summary, theme)));
	}
	if (!base && entry.member.name === "Bash" && (entry.member.resultLineCount ?? 0) > 0) {
		const n = entry.member.resultLineCount!;
		parts.push(paintFg(`${n} line${n === 1 ? "" : "s"}`, theme.textMuted));
	}
	const dur = durationLabel(entry.totalDurationMs);
	if (dur) {
		parts.push(paintFg(dur, theme.textDim));
	}
	return parts.join(" · ");
}

function stripRepeatedHeaderTarget(title: string, target: string): string {
	if (!target) return title;
	const candidates = [target, target.slice(0, 96)];
	for (const candidate of candidates) {
		if (!candidate) continue;
		const suffix = ` ${candidate}`;
		if (title.endsWith(suffix) && title.length > suffix.length) {
			return title.slice(0, -suffix.length).trimEnd();
		}
	}
	return title;
}

function renderGroupedActivityRow(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	hovered: boolean,
): string[] {
	const group = row.group ?? [];
	const expanded = row.collapsed === false;
	const cardBg = hovered ? theme.hoverBg : theme.panelBg;
	const dotColor =
		row.status === "error"
			? theme.accentError
			: row.status === "live"
				? theme.accentSecondary
				: theme.textMuted;
	const title = sanitizeActivityTitle(row.activityTitle ?? `Explored ${group.length} operations`);
	const items = coalesceGroupMembers(group);

	if (!expanded) {
		if (items.length === 1 && items[0]!.member.name === "Bash") {
			const item = items[0]!;
			const badge = formatGroupMemberBadge(item, theme);
			const cmdRaw = item.target || stripRepeatedHeaderTarget(title, item.target);
			const innerMax = Math.max(1, width - 9);
			const badgeCols = badge ? visibleWidth(badge) + 2 : 0;
			const cmdBudget = Math.max(16, innerMax - 4 - badgeCols);
			const isSearchCmd = /\b(?:rg|grep|ag|ack)\b/i.test(cmdRaw);
			const cmdText = isSearchCmd
				? compactSingleLine(cmdRaw, Math.min(COMPACT_SEARCH_MAX_COLS, cmdBudget))
				: compactSingleLine(cmdRaw, cmdBudget);
			const cmdPainted = paintShellCommand(cmdText, theme);
			const body = `${paintFg("$", theme.accentSecondary)} ${cmdPainted}${badge ? `  ${badge}` : ""} ${paintFg("▸", theme.textDim)}`;
			return [
				paintSurfaceBand(`     ${paintFg("●", hovered ? theme.accentPrimary : dotColor)} ${body}`, width, theme.canvasBg),
			];
		}
		let collapsedMeta = "";
		if (row.activityPhase === "wait") {
			const latestSummary = [...group].reverse().find((m) => m.summary)?.summary;
			const totalMs = group.reduce((acc, m) => acc + (typeof m.durationMs === "number" ? m.durationMs : 0), 0);
			const elapsed = totalMs >= 1000 ? `${Math.round(totalMs / 1000)}s` : "";
			const targetId = [...group].reverse().find((m) => m.preview)?.preview;
			const targetPart = targetId && !title.includes(targetId) ? ` ${paintFg(targetId, theme.accentSecondary)}` : "";
			const countPart = group.length > 1 ? ` ${paintFg(`×${group.length}`, theme.textDim)}` : "";
			const elapsedPart = elapsed ? ` ${paintFg(elapsed, theme.textDim)}` : "";
			const sumPart = latestSummary
				? ` ${paintFg(`· ${latestSummary}`, summaryBadgeColor(latestSummary, theme))}`
				: "";
			collapsedMeta = `${targetPart}${countPart}${elapsedPart}${sumPart}`;
		} else if (group.length > 1 && items.length === 1) {
			collapsedMeta = ` ${paintFg(`×${group.length}`, theme.textDim)}`;
		}
		const styledTitle = renderGroupedTitle(title, group, theme, hovered, Math.max(12, width - 22 - visibleWidth(collapsedMeta)));
		const body = `${styledTitle}${collapsedMeta} ${paintFg("▸", theme.textDim)}`;
		const wrapped = wrapLine(body, Math.max(1, width - 9));
		return wrapped.map((w, idx) =>
			paintSurfaceBand(`${idx === 0 ? `     ${paintFg("●", hovered ? theme.accentPrimary : dotColor)} ` : "       "}${w}`, width, theme.canvasBg),
		);
	}

	const rail = { char: "▎", fg: row.status === "error" ? theme.accentError : row.status === "live" ? theme.accentSecondary : theme.hairline, padLeft: 2 };
	const cardInnerW = Math.max(1, width - 8);

	if (items.length === 1 && items[0]!.member.name === "Bash") {
		const item = items[0]!;
		const headerTitle = stripRepeatedHeaderTarget(title, item.target);
		const headerLeft = `${paintFg(headerTitle, theme.textMuted)} ${paintFg("▾", theme.textDim)}`;
		const headerRight = formatGroupMemberBadge(item, theme);
		const out: string[] = [
			paintCardRow("", width, theme.canvasBg, cardBg, 2, rail),
			...alignTitleRows(headerLeft, headerRight, cardInnerW).map((tl) =>
				paintCardRow(tl, width, theme.canvasBg, cardBg, 2, rail),
			),
		];
		if (item.target) {
			const cmdWrapped = wrapLine(
				`${paintFg("$", theme.accentSecondary)} ${paintShellCommand(item.target, theme)}`,
				cardInnerW,
			);
			for (const cl of cmdWrapped) {
				out.push(paintCardRow(cl, width, theme.canvasBg, cardBg, 2, rail));
			}
		}
		const rawOutput = (item.output ?? row.activityDetails?.at(-1)?.content ?? "").trim();
		if (rawOutput && rawOutput !== "(no output)") {
			out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
			const maxLines = item.status === "live" ? 6 : item.status === "error" ? 12 : 24;
			for (const line of renderShellOutputLines(rawOutput, cardInnerW, theme, cardBg, false, item.status === "error", maxLines)) {
				out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
			}
		}
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		return out;
	}

	const out: string[] = [
		paintCardRow("", width, theme.canvasBg, cardBg, 2, rail),
		paintCardRow(`${renderGroupedTitle(title, group, theme, false, Math.max(16, cardInnerW - 14))} ${paintFg("▾", theme.textDim)}`, width, theme.canvasBg, cardBg, 2, rail),
	];

	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const m = item.member;
		const branch = i === items.length - 1 ? "└─" : "├─";
		const left =
			m.name === "Bash"
				? item.target
					? `${paintFg(branch, theme.textDim)} ${paintFg("$", theme.accentSecondary)} ${paintShellCommand(item.target, theme)}`
					: `${paintFg(branch, theme.textDim)} ${paintFg("Shell", theme.textPrimary)}`
				: (() => {
						const { verb } = toolGlyph(m.name, item.status);
						const isSearch = SEARCH_TOOL_NAMES.has(m.name);
						const verbFg = item.status === "error" ? theme.accentError : isSearch ? theme.accentPrimary : theme.textPrimary;
						const shownTarget = isSearch && item.target
							? compactSingleLine(item.target, Math.max(12, Math.min(COMPACT_SEARCH_MAX_COLS, cardInnerW - visibleWidth(verb) - 14)))
							: item.target;
						return `${paintFg(branch, theme.textDim)} ${paintFg(verb, verbFg)}${shownTarget ? ` ${paintFg(shownTarget, theme.accentSecondary)}` : ""}`;
					})();
		const right = formatGroupMemberBadge(item, theme);
		for (const tl of alignTitleRows(left, right, cardInnerW)) {
			out.push(paintCardRow(tl, width, theme.canvasBg, cardBg, 2, rail));
		}
		const isWireSend = m.name === "WireSend" || m.name === "mcp__wire__wire_send";
		if (isWireSend && m.preview?.includes("\n")) {
			const extraLines = m.preview.trim().split("\n").slice(1);
			for (const extra of extraLines) {
				if (!extra.trim()) {
					out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
					continue;
				}
				for (const wl of wrapLine(paintFg(extra, theme.textPrimary), Math.max(1, cardInnerW - 3))) {
					out.push(paintCardRow(`   ${wl}`, width, theme.canvasBg, cardBg, 2, rail));
				}
			}
		}
		if (isWireSend && item.output?.trim() && item.output.trim() !== "(no output)") {
			for (const line of renderShellOutputLines(item.output, cardInnerW, theme, cardBg, true, item.status === "error", Number.POSITIVE_INFINITY)) {
				out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
			}
		} else if (m.name === "Bash" && item.status === "error" && item.output?.trim()) {
			for (const line of renderShellOutputLines(item.output, cardInnerW, theme, cardBg, false, true, 3)) {
				out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
			}
		}
		if (m.diff && m.diff.trim()) {
			const diffLines = renderTui3InlineDiff(
				m.diff,
				m.preview,
				cardInnerW,
				theme,
				true,
				resolveRandomDiffMode(`${row.id}:${i}`),
			);
			for (const dl of diffLines) {
				out.push(paintCardRow(dl, width, theme.canvasBg, cardBg, 2, rail));
			}
		}
	}
	out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
	return out;
}

function renderShellOutputLines(
	output: string,
	innerWidth: number,
	theme: Tui3Theme,
	cardBg: string,
	expanded: boolean,
	isError: boolean,
	maxLines?: number,
): string[] {
	const raw = resolveTerminalCarriageReturns(output, false).trimEnd().split("\n").map(sanitizeSurfaceText);
	const cap = maxLines ?? (expanded ? 36 : 8);
	const truncated = raw.length > cap;
	const visible = truncated ? raw.slice(-cap) : raw;
	const out: string[] = [];
	if (truncated) {
		out.push(paintFg(`(${raw.length - cap} earlier lines · click or Ctrl+O)`, theme.textMuted));
	}
	const fallbackFg = isError ? theme.accentError : theme.textPrimary;
	const highlighted = isError
		? visible.map((text) => [{ text, fg: fallbackFg }])
		: highlightBlockToSpanLines(visible, "bash", theme, fallbackFg);
	for (const spans of highlighted) {
		for (const wrapped of wrapStyledSpans(spans, cardBg, innerWidth)) {
			out.push(wrapped);
		}
	}
	return out;
}

function renderPlanCard(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	hovered: boolean,
): string[] {
	const items = row.planItems ?? [];
	const doneCount = items.filter((it) => it.status === "completed").length;
	const cardBg = hovered ? theme.hoverBg : theme.panelBg;
	const rail = { char: "▎", fg: theme.accentThinking, padLeft: 2 };
	const cardInnerW = Math.max(1, width - 8);
	const headLeft = `${paintFgBold("●", theme.accentThinking)} ${paintFgBold("Plan", theme.textPrimary)}`;
	const headRight = paintFg(`${doneCount}/${items.length} done`, doneCount === items.length ? theme.accentSuccess : theme.textMuted);
	const out: string[] = [
		paintCardRow("", width, theme.canvasBg, cardBg, 2, rail),
		...alignTitleRows(headLeft, headRight, cardInnerW).map((tl) =>
			paintCardRow(tl, width, theme.canvasBg, cardBg, 2, rail),
		),
	];
	for (const item of items) {
		const isDone = item.status === "completed";
		const isActive = item.status === "in_progress";
		const glyph = isDone ? paintFgBold("✓", theme.accentSuccess) : isActive ? paintFgBold("▸", theme.accentPrimary) : paintFg("○", theme.textDim);
		const textStyle = isDone ? paintFg(item.text, theme.textMuted) : isActive ? paintFgBold(item.text, theme.textPrimary) : paintFg(item.text, theme.textSecondary);
		const wrapped = wrapLine(textStyle, Math.max(1, cardInnerW - 2));
		wrapped.forEach((w, idx) => {
			out.push(paintCardRow(`${idx === 0 ? `${glyph} ` : "  "}${w}`, width, theme.canvasBg, cardBg, 2, rail));
		});
	}
	out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
	return out;
}

function renderCodePreviewLines(
	output: string,
	lang: string | undefined,
	innerWidth: number,
	theme: Tui3Theme,
	cardBg: string,
	expanded: boolean,
): string[] {
	const raw = output.replace(/\r\n/g, "\n").trimEnd().split("\n").map(sanitizeSurfaceText);
	const cap = expanded ? 36 : 12;
	const visible = raw.slice(0, cap);
	const out: string[] = [];
	const gutterW = Math.max(3, String(visible.length).length + 1);
	const highlighted = highlightBlockToSpanLines(visible, lang, theme, theme.textPrimary);
	highlighted.forEach((spans, idx) => {
		const lineNo = String(idx + 1).padStart(gutterW - 1);
		const prefixFirst = [{ text: `${lineNo}  `, fg: theme.diffLineNumber, bg: cardBg }];
		const prefixRest = [{ text: " ".repeat(gutterW + 1), fg: theme.diffLineNumber, bg: cardBg }];
		for (const wrapped of wrapStyledSpans(spans, cardBg, innerWidth, { prefixFirst, prefixRest })) {
			out.push(wrapped);
		}
	});
	if (raw.length > cap) {
		out.push(paintFg(`… ${raw.length - cap} more lines (click or Ctrl+O)`, theme.textMuted));
	}
	return out;
}

/**
 * Render any tool row in TUI3's two-tier grammar:
 * - Tier 1: quiet indented single-line Inline Tools on canvasBg
 * - Tier 2: floating padded Block Cards on panelBg with left `▎` border & embedded diffs
 */
export function renderTui3ToolRow(
	row: TranscriptRow,
	width: number,
	theme: Tui3Theme,
	hovered = false,
	animationTimeMs = 0,
): string[] {
	if (width <= 0) return [];
	if (row.planItems && row.planItems.length > 0) {
		return renderPlanCard(row, width, theme, hovered);
	}
	if (row.group && row.group.length > 0) {
		return renderGroupedActivityRow(row, width, theme, hovered);
	}
	if (isInlineToolRow(row) && row.collapsed !== false) {
		return renderTier1InlineTool(row, width, theme, hovered);
	}

	const isEdit = EDIT_TOOL_NAMES.has(row.name ?? "");
	const isLive = row.status === "live";
	const isErr = row.status === "error";
	const cardBg = hovered ? theme.hoverBg : theme.panelBg;
	const railFg = isErr ? theme.accentError : isLive ? theme.accentSecondary : isEdit ? theme.accentSuccess : row.name === "Compact" ? theme.accentThinking : theme.hairline;
	const rail = { char: "▎", fg: railFg, padLeft: 2 };
	const cardInnerW = Math.max(1, width - 8);

	if (row.name === "Compact") {
		const title = isErr
			? paintFgBold("✗ Compaction failed", theme.accentError)
			: isLive
				? paintFgBold("● Compacting context…", theme.accentThinking)
				: paintFg("● Context compacted", theme.accentSuccess);
		const liveElapsedMs =
			isLive && row.createdAt !== undefined && animationTimeMs >= row.createdAt
				? animationTimeMs - row.createdAt
				: row.durationMs;
		const dur =
			liveElapsedMs !== undefined && liveElapsedMs >= 60_000
				? `${Math.floor(liveElapsedMs / 60_000)}m ${String(Math.floor((liveElapsedMs % 60_000) / 1000)).padStart(2, "0")}s`
				: durationLabel(liveElapsedMs);
		const out: string[] = [
			paintCardRow("", width, theme.canvasBg, cardBg, 2, rail),
			...alignTitleRows(title, dur ? paintFg(dur, theme.textDim) : "", cardInnerW).map((tl) =>
				paintCardRow(tl, width, theme.canvasBg, cardBg, 2, rail),
			),
		];
		if (!isLive && row.content.trim()) {
			for (const w of wrapLine(paintFg(row.content.trim(), isErr ? theme.accentError : theme.textMuted), cardInnerW)) {
				out.push(paintCardRow(w, width, theme.canvasBg, cardBg, 2, rail));
			}
		}
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		return out;
	}

	const { glyph, verb } = toolGlyph(row.name, row.status);
	const target = formatToolTarget(row.preview);
	const right = formatToolStatsBadge(row, target, theme, true);

	const titleLeft =
		row.name === "Bash"
			? `${paintFg("#", theme.accentSecondary)} ${paintShellCommand(target || "Shell", theme)}`
			: row.name === "AskUserQuestion"
				? `${paintFg("●", theme.accentSecondary)} ${paintFg("Question", theme.textSecondary)}${target ? ` ${paintFg(target, theme.textPrimary)}` : ""}`
				: (() => {
						const isSearch = SEARCH_TOOL_NAMES.has(row.name ?? "");
						const verbFg = isErr ? theme.accentError : isSearch ? theme.accentPrimary : theme.textMuted;
						const targetFg = isErr ? theme.accentError : isSearch ? theme.accentSecondary : theme.textMuted;
						const shownTarget = isSearch && target
							? compactSingleLine(target, Math.max(12, Math.min(COMPACT_SEARCH_MAX_COLS, cardInnerW - 16)))
							: target;
						return `${paintFg(glyph, isErr ? theme.accentError : isSearch ? theme.accentPrimary : theme.textMuted)} ${paintFg(verb, verbFg)}${shownTarget ? ` ${paintFg(shownTarget, targetFg)}` : ""}`;
					})();

	const out: string[] = [
		paintCardRow("", width, theme.canvasBg, cardBg, 2, rail),
		...alignTitleRows(titleLeft, right, cardInnerW).map((tl) =>
			paintCardRow(tl, width, theme.canvasBg, cardBg, 2, rail),
		),
	];

	if (isEdit && row.diff && row.collapsed !== true) {
		const diffLines = renderTui3InlineDiff(
			row.diff,
			target || row.preview,
			cardInnerW,
			theme,
			row.collapsed === false,
			resolveRandomDiffMode(row.id),
		);
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		for (const dl of diffLines) {
			out.push(paintCardRow(dl, width, theme.canvasBg, cardBg, 2, rail));
		}
	} else if (isEdit && !row.diff && row.content.trim() && row.collapsed !== true) {
		const lang = detectDiffLanguage(target || row.preview);
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		for (const line of renderCodePreviewLines(row.content, lang, cardInnerW, theme, cardBg, row.collapsed === false)) {
			out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
		}
	} else if (row.name === "Bash" && target) {
		const cmdWrapped = wrapLine(`${paintFg("$", theme.accentSecondary)} ${paintShellCommand(target, theme)}`, cardInnerW);
		for (const cl of cmdWrapped) {
			out.push(paintCardRow(cl, width, theme.canvasBg, cardBg, 2, rail));
		}
	} else if ((row.name === "WireSend" || row.name === "mcp__wire__wire_send") && row.preview?.includes("\n")) {
		const extraLines = row.preview.trim().split("\n").slice(1);
		for (const extra of extraLines) {
			if (!extra.trim()) {
				out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
				continue;
			}
			for (const wl of wrapLine(paintFg(extra, theme.textPrimary), cardInnerW)) {
				out.push(paintCardRow(wl, width, theme.canvasBg, cardBg, 2, rail));
			}
		}
	}

	if (isErr && row.content.trim()) {
		for (const line of renderShellOutputLines(row.content, cardInnerW, theme, cardBg, row.collapsed === false, true)) {
			out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
		}
	} else if (row.name === "Read" && row.content.trim()) {
		const lang = detectDiffLanguage(target || row.preview);
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		for (const line of renderCodePreviewLines(row.content, lang, cardInnerW, theme, cardBg, row.collapsed === false)) {
			out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
		}
	} else if (!isEdit && row.content.trim()) {
		const isWireSendRow = row.name === "WireSend" || row.name === "mcp__wire__wire_send";
		out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
		for (const line of renderShellOutputLines(
			row.content,
			cardInnerW,
			theme,
			cardBg,
			row.collapsed === false,
			false,
			isWireSendRow ? Number.POSITIVE_INFINITY : undefined,
		)) {
			out.push(paintCardRow(line, width, theme.canvasBg, cardBg, 2, rail));
		}
	} else if (row.collapsed === false && row.content.trim() && isEdit && row.diff) {
		for (const w of wrapLine(paintFg(row.content.trim(), theme.textMuted), cardInnerW)) {
			out.push(paintCardRow(w, width, theme.canvasBg, cardBg, 2, rail));
		}
	}

	out.push(paintCardRow("", width, theme.canvasBg, cardBg, 2, rail));
	return out;
}

const FLEET_SPINNERS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

function sanitizeSingleLine(raw: string | undefined): string {
	if (!raw) return "";
	return raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function formatCompactElapsed(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const m = Math.floor(sec / 60);
	const s = Math.floor(sec % 60);
	return `${m}m${String(s).padStart(2, "0")}s`;
}

function formatCompactTokens(tokens: { input: number; output: number } | undefined): string {
	if (!tokens) return "";
	const tot = tokens.input + tokens.output;
	if (tot <= 0) return "";
	return tot >= 1000 ? `↓${(tot / 1000).toFixed(1)}k` : `↓${tot}`;
}

function cleanFleetTitle(g: FleetGroupView): string {
	switch (g.source) {
		case "workflow":
			return "Workflow";
		case "zeus":
			return "Zeus";
		case "mcp-zeus":
			return "Zeus · MCP";
		case "fleet":
			return "Fleet";
		case "nest":
			return "Nest";
		case "agent":
			return "Agents";
		default:
			return sanitizeSingleLine(g.label.replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, "")) || "Workflow";
	}
}

function extractPhaseTag(g: FleetGroupView): string {
	for (const w of g.workers) {
		const candidates = [w.activity, ...(w.activityLog ?? [])];
		for (const c of candidates) {
			if (!c) continue;
			const m = c.match(/^\[([A-Za-z0-9_-]{2,18})\]/);
			if (m?.[1]) return m[1];
		}
	}
	return "";
}

function cleanWorkerActivity(activity: string | undefined, workerType: string, phaseTag: string): string {
	let s = sanitizeSingleLine(activity);
	if (!s) return "";
	if (phaseTag && s.startsWith(`[${phaseTag}]`)) {
		s = s.slice(phaseTag.length + 2).trim();
	}
	if (s === workerType) return "starting…";
	if (s.startsWith(`${workerType} `)) {
		s = s.slice(workerType.length).trim();
	}
	return s;
}

function microProgressBar(done: number, total: number, theme: Tui3Theme): string {
	const cells = 4;
	const filled = total > 0 ? Math.min(cells, Math.round((done / total) * cells)) : 0;
	return `${paintFg("▪".repeat(filled), theme.accentSuccess)}${paintFg("░".repeat(cells - filled), theme.textDim)}`;
}

/**
 * TUI3-native floating workflow/fleet progress card:
 * - Left `▎` accent rail on `panelBg` (no heavy box chrome or emojis)
 * - Fixed-width aligned role / live elapsed / token columns so ticking timers never jitter
 * - Single-line sanitized status (prevents newline breaks onto col 0)
 * - Focused worker opens a subtle `codeBg` tail drawer inline
 */
export function renderTui3FleetGroup(
	g: FleetGroupView,
	width: number,
	theme: Tui3Theme,
	focus?: number | null,
	animationTimeMs = 0,
): string[] {
	const out: string[] = [];
	const anyRunning = g.workers.some((w) => w.phase === "start" || w.phase === "running");
	const anyError = g.workers.some((w) => w.phase === "error");
	const doneCount = g.workers.filter((w) => w.phase === "done" || w.phase === "error").length;
	const totalCount = g.workers.length;
	const railFg = anyError ? theme.accentError : anyRunning ? theme.accentSecondary : theme.accentSuccess;
	const rail = { char: "▎", fg: railFg, padLeft: 2 };
	const cardInnerW = Math.max(1, width - 8);

	const titleName = cleanFleetTitle(g);
	const phaseTag = extractPhaseTag(g);
	const spinnerIdx = Math.floor(Math.max(0, animationTimeMs) / 90) % FLEET_SPINNERS.length;
	const spinnerGlyph = FLEET_SPINNERS[spinnerIdx]!;

	const earliestStart = g.workers.reduce<number | undefined>(
		(acc, w) => (w.startedAt !== undefined ? (acc === undefined ? w.startedAt : Math.min(acc, w.startedAt)) : acc),
		undefined,
	);
	const nowMs = Date.now();
	const groupElapsedMs = earliestStart !== undefined ? Math.max(0, nowMs - earliestStart) : undefined;
	const groupElapsed = formatCompactElapsed(groupElapsedMs);

	const headerLeft =
		`${paintFg("✦", railFg)} ${paintFgBold(titleName, theme.textPrimary)}` +
		(phaseTag ? ` ${paintFg("·", theme.textDim)} ${paintFg(phaseTag, theme.accentPrimary)}` : "");
	const meter = microProgressBar(doneCount, totalCount, theme);
	const rightParts = [`${meter} ${paintFg(`${doneCount}/${totalCount}`, theme.textSecondary)}`];
	if (groupElapsed) rightParts.push(paintFg(groupElapsed, theme.textDim));
	if (anyRunning) rightParts.push(paintFg("esc", theme.textDim));
	const headerRight = rightParts.join(paintFg(" · ", theme.textDim));

	out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
	for (const tl of alignTitleRows(headerLeft, headerRight, cardInnerW)) {
		out.push(paintCardRow(tl, width, theme.canvasBg, theme.panelBg, 2, rail));
	}

	const roleColW = Math.min(
		16,
		Math.max(8, ...g.workers.map((w) => sanitizeSingleLine(w.workerType).length)),
	);

	for (let i = 0; i < g.workers.length; i++) {
		const w = g.workers[i]!;
		const isLast = i === g.workers.length - 1;
		const running = w.phase === "start" || w.phase === "running";
		const isErr = w.phase === "error";
		const focused = focus === w.index;
		const branch = isLast ? "└─" : "├─";
		const glyph = isErr
			? paintFg("✗", theme.accentError)
			: running
				? paintFg(spinnerGlyph, theme.accentSecondary)
				: paintFg("✓", theme.accentSuccess);

		const roleRaw = sanitizeSingleLine(w.workerType);
		const roleClipped = roleRaw.length > roleColW ? `${roleRaw.slice(0, roleColW - 1)}…` : roleRaw.padEnd(roleColW, " ");

		const workerElapsedMs = running
			? w.startedAt !== undefined
				? Math.max(0, nowMs - w.startedAt)
				: w.elapsedMs
			: w.elapsedMs;
		const elapsedStr = formatCompactElapsed(workerElapsedMs).padStart(6, " ");
		const tokStr = formatCompactTokens(w.tokens);

		const statusRaw = running
			? cleanWorkerActivity(w.activity, w.workerType, phaseTag) || "working…"
			: sanitizeSingleLine(w.summary) || cleanWorkerActivity(w.activity, w.workerType, phaseTag) || sanitizeSingleLine(w.task);

		const prefix =
			`${paintFg(branch, theme.textDim)} ${glyph} ` +
			`${running || focused ? paintFg(roleClipped, theme.textPrimary) : paintFg(roleClipped, theme.textSecondary)} ` +
			`${paintFg(elapsedStr, theme.textDim)}` +
			(tokStr ? ` ${paintFg(tokStr.padStart(6, " "), theme.textDim)}` : "");
		const suffix = focused ? ` ${paintFg("◀", theme.accentPrimary)}` : "";
		const remaining = Math.max(0, cardInnerW - visibleWidth(prefix) - visibleWidth(suffix) - 2);
		const statusClipped =
			remaining > 2 && statusRaw
				? statusRaw.length > remaining
					? `${statusRaw.slice(0, Math.max(1, remaining - 1))}…`
					: statusRaw
				: "";
		const statusPainted = statusClipped
			? `  ${paintFg(statusClipped, isErr ? theme.accentError : running ? theme.textSecondary : theme.textMuted)}`
			: "";

		const rowBg = focused ? theme.codeBg : theme.panelBg;
		out.push(paintCardRow(`${prefix}${statusPainted}${suffix}`, width, theme.canvasBg, rowBg, 2, rail));

		if (focused && w.outputTail) {
			const tailLines = w.outputTail.split("\n").filter((l) => l.trim().length > 0).slice(-5);
			const tailInner = Math.max(1, cardInnerW - 5);
			for (const ln of tailLines) {
				const clean = sanitizeSingleLine(ln);
				const clipped = clean.length > tailInner ? `${clean.slice(0, Math.max(1, tailInner - 1))}…` : clean;
				out.push(
					paintCardRow(
						`   ${paintFg("▏", theme.accentPrimary)} ${paintFg(clipped, theme.textMuted)}`,
						width,
						theme.canvasBg,
						theme.codeBg,
						2,
						rail,
					),
				);
			}
		}
	}

	if (totalCount > 1 || (focus !== null && focus !== undefined)) {
		out.push(
			paintCardRow(
				`   ${paintFg("←/→ odak · Enter oturum", theme.textDim)}`,
				width,
				theme.canvasBg,
				theme.panelBg,
				2,
				rail,
			),
		);
	}
	out.push(paintCardRow("", width, theme.canvasBg, theme.panelBg, 2, rail));
	return out;
}
