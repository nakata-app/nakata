/**
 * Shared text sanitization, attachment metadata cards, semantic activity
 * classification/grouping, and live status bars / overlays for the TUI2 timeline.
 */

import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { inspectVerb } from "../agent/activity.ts";
import {
	formatByteSize,
	formatDurationSec,
	formatLabelFromMime,
	formatLabelFromVideo,
} from "../cli/at-mention.ts";
import type { TranscriptAttachment, TranscriptRow } from "../interactive-core/turn-state.ts";
import type { ActivityPhase } from "../types/core.ts";
import { buildActivityStream } from "./activity-model.ts";
import { ansiVisibleWidth } from "./markdown.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import { colorToAnsi, type Theme } from "./shared/theme.ts";
import { BRAILLE_SPINNER_TICK_MS, spinnerFrames } from "./shared/tui-visuals.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { highlightShellCommand } from "./syntax-highlight.ts";
import {
	detectTerminalImageProtocol,
	encodeITermImage,
	encodeKittyImage,
	KITTY_LOGO_IMAGE_ID,
} from "./terminal-image.ts";
import { shellPreviewExpired } from "./tool-overlay.ts";
import { fitAnsi, renderBorderBox, truncateAnsi } from "./view-chrome.ts";
import type { ToolOverlayView, ViewState } from "./view-state.ts";
import { bandLines } from "./view-surfaces.ts";

/** C0 (0x00-0x1f) control bytes plus DEL (0x7f), excluding harmless \t \r \n. */
const CONTROL_BYTES = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const MAX_OVERLAY_OUTPUT_CHARS = 4_000;
const TOOL_OVERLAY_PENDING_BG = "rgb(68,68,76)";
const TOOL_OVERLAY_SUCCESS_BG = "rgb(62,78,68)";
const TOOL_OVERLAY_ERROR_BG = "rgb(86,66,66)";
const SHELL_RAIL_MAX_COMMAND_LINES = 1;

export function expandTabs(line: string): string {
	return line.includes("\t") ? line.replace(/\t/g, "  ") : line;
}

/** Sanitize a raw line for terminal display (strips C0/DEL & replaces C1). */
export function sanitizeTextLine(line: string): string {
	const noControls = line.replace(/[\x08\x0b\x0c]/g, "").replace(CONTROL_BYTES, "");
	return expandTabs(noControls.replace(/[\u0080-\u009f]/g, "\ufffd"));
}

/** True when output sample is dominated by binary/non-printable bytes. */
export function isBinarySample(lines: string[]): boolean {
	let total = 0;
	let binary = 0;
	for (const l of lines) {
		for (let i = 0; i < l.length; i++) {
			const code = l.charCodeAt(i);
			if (code === 0 || code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126)) {
				continue;
			}
			if (code >= 160) continue;
			if (code < 32 && code !== 9) binary++;
			total++;
		}
	}
	if (total === 0) return false;
	return binary / total > 0.2;
}

export function trimBlankRuns(text: string): string {
	return text.replace(/^\n+/, "").replace(/\n+$/, "").replace(/\n{3,}/g, "\n\n");
}

export function toolOutputColor(line: string, fallback: string | undefined): string | undefined {
	return /^\s*(?:[▲⚠]\s*)?(?:\[WARNING\]|WARNING\b)/i.test(line)
		? "ansi:yellow"
		: fallback;
}

/** Shared m:ss or Ns formatter for live elapsed & silence timers. */
function formatWholeSecondsClock(ms: number): string {
	return ms < 60_000
		? `${Math.floor(ms / 1000)}s`
		: `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")}`;
}

function compactAttachmentPath(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	const parts = normalized.split("/").filter(Boolean);
	if (parts.length <= 2) return normalized;
	const name = parts.at(-1)!;
	if (normalized.startsWith("/Users/")) return `/Users/…/${name}`;
	return `${normalized.startsWith("/") ? "/" : ""}${parts[0]}/…/${name}`;
}

export interface AttachmentSummary {
	label: string;
	format: string;
	dimensions: string | null;
	duration: string | null;
	size: string | null;
	codec: string | undefined;
	name: string;
	compactPath: string | null;
	titleParts: string[];
	detailLines: string[];
}

/** Format shared image/video attachment metadata (type, format, dimensions, size, path). */
export function describeAttachment(
	attachment: TranscriptAttachment,
	index: number,
): AttachmentSummary {
	const image = attachment.kind === "image";
	const label = `${image ? "Image" : "Video"} #${index}`;
	const format = image
		? formatLabelFromMime(attachment.mediaType)
		: formatLabelFromVideo(attachment.mediaType, attachment.container);
	const dimensions =
		attachment.width != null && attachment.height != null
			? `${attachment.width}x${attachment.height}`
			: null;
	const size =
		attachment.sizeBytes != null ? formatByteSize(attachment.sizeBytes) : null;
	const duration =
		!image && attachment.durationSec != null
			? formatDurationSec(attachment.durationSec)
			: null;
	const compactPath = attachment.path ? compactAttachmentPath(attachment.path) : null;
	const titleParts = [
		label,
		format,
		dimensions,
		duration,
		attachment.codec,
		size,
		attachment.name,
	].filter((part): part is string => Boolean(part));
	const detailLines = [
		`Format: ${format}`,
		...(dimensions ? [`Dimensions: ${dimensions.replace("x", " x ")}`] : []),
		...(duration ? [`Duration: ${duration}`] : []),
		...(!image && attachment.codec ? [`Codec: ${attachment.codec}`] : []),
		...(size ? [`Size: ${size}`] : []),
		...(compactPath ? [`Path: ${compactPath}`] : []),
	];
	return {
		label,
		format,
		dimensions,
		duration,
		size,
		codec: attachment.codec,
		name: attachment.name,
		compactPath,
		titleParts,
		detailLines,
	};
}

/** Old image/video metadata cards used above the composer and in user turns. */
export function renderAttachmentCards(
	attachments: readonly TranscriptAttachment[],
	width: number,
	theme: Theme,
): string[] {
	if (attachments.length === 0 || width < 4) return [];
	const out: string[] = [];
	let imageIndex = 0;
	let videoIndex = 0;
	const imageProtocol = detectTerminalImageProtocol();
	for (const attachment of attachments) {
		const image = attachment.kind === "image";
		const index = image ? ++imageIndex : ++videoIndex;
		if (image && attachment.thumbnailBase64 && imageProtocol) {
			const aspect =
				attachment.width != null && attachment.height != null && attachment.height > 0
					? attachment.width / attachment.height
					: 1;
			const thumbW = Math.max(4, Math.min(20, width - 2));
			const thumbH = Math.max(2, Math.round(thumbW / aspect));
			const seq =
				imageProtocol === "iterm2"
					? encodeITermImage(attachment.thumbnailBase64, thumbW, thumbH)
					: encodeKittyImage(
							attachment.thumbnailBase64,
							thumbW,
							thumbH,
							KITTY_LOGO_IMAGE_ID + index,
						);
			out.push(seq);
		}
		const summary = describeAttachment(attachment, index);
		const title = summary.titleParts.join(" · ");
		out.push(
			...wrapLine(
				`${paint(title, theme.header)}${paint("  [× remove]", theme.toolError)}`,
				width,
			),
		);
		const details = summary.detailLines.map((line) => paint(line, theme.assistant));
		out.push(
			...renderBorderBox(details, width, theme, { borderColor: theme.toolOk }),
		);
	}
	return out;
}

export function mcpDisplayName(name: string): string | null {
	if (!name.startsWith("mcp__")) return null;
	const [, server, ...rest] = name.split("__");
	if (!server) return null;
	let action = rest.join("__").replaceAll("__", " ").replaceAll("_", " ").trim();
	if (action.startsWith(`${server} `)) action = action.slice(server.length + 1);
	if (server === "zeus") {
		return `⚡ Zeus${action ? ` ${action}` : ""}`;
	}
	return action ? `${server} · ${action}` : server;
}

export type ActivityKind =
	| "inspect"
	| "read"
	| "search"
	| "command"
	| "edit"
	| "test"
	| "verify"
	| "warning"
	| "error";

const EXPLORATION_TOOLS = new Set(["Read", "LS", "Grep", "Glob"]);
const DELEGATION_TOOLS = new Set(["Agent", "Zeus", "Nest", "SendMessage"]);
const MONITORING_TOOLS = new Set([
	"BashOutput",
	"TaskGet",
	"TaskList",
	"TaskOutput",
	"Monitor",
]);
export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const STANDALONE_TOOLS = new Set(["Plan", "AskUserQuestion"]);

/** Classify a tool row into a semantic activity kind for timeline colouring. */
export function activityKind(name: string | undefined): ActivityKind {
	const n = name ?? "";
	if (EDIT_TOOLS.has(n)) return "edit";
	if (n === "Read") return "read";
	if (n === "Grep" || n === "Glob" || n === "LS" || n === "WebSearch") return "search";
	if (/^(Test|Typecheck|Verify|Build|Lint)$/i.test(n)) return "verify";
	return "command";
}

/** Marker colour per activity kind + status. */
export function activityColor(
	kind: ActivityKind,
	status: "live" | "complete" | "error",
	theme: Theme,
): string | undefined {
	if (status === "error") return theme.toolError;
	if (status === "live") return theme.toolRunning;
	switch (kind) {
		case "edit":
		case "test":
		case "verify":
			return theme.toolOk;
		case "search":
		case "warning":
			return theme.permission;
		case "read":
			return theme.system;
		default:
			return theme.question;
	}
}

/** Semantic colour for a narrated activity phase. */
export function activityPhaseColor(phase: ActivityPhase, theme: Theme): string {
	switch (phase) {
		case "investigating":
			return theme.question;
		case "implementing":
			return theme.assistant;
		case "verifying":
		case "finalizing":
			return theme.toolOk;
		case "recovering":
			return theme.toolError;
	}
}

/** Phase of the last narrated activity row, scanning back until a user or assistant boundary. */
export function lastActivityPhase(rows: readonly TranscriptRow[]): ActivityPhase | null {
	for (let i = rows.length - 1; i >= 0; i--) {
		const r = rows[i]!;
		if (r.kind === "user" || r.kind === "assistant") return null;
		if (r.kind === "activity" && r.phase) return r.phase;
	}
	return null;
}

export interface LiveActivityPhase {
	verb: string;
	kind: ActivityKind;
	/** Salient target (filename/query) when a single op dominates. */
	target?: string;
	reads: number;
	searches: number;
	gitChecks: number;
	commands: number;
	recovering: boolean;
}

export function liveVerbFor(
	name: string | undefined,
	preview?: string,
): { verb: string; kind: ActivityKind } {
	const n = name ?? "";
	if (EDIT_TOOLS.has(n)) {
		return { verb: n === "Write" ? "Writing" : "Editing", kind: "edit" };
	}
	if (n === "WebSearch" || n === "WebFetch") return { verb: "Researching", kind: "search" };
	if (n === "Read" || n === "LS" || n === "Glob" || n === "Grep") {
		return {
			verb: n === "Read" ? "Reading" : n === "LS" ? "Listing" : "Searching",
			kind: n === "Grep" || n === "Glob" ? "search" : "read",
		};
	}
	if (/^Typecheck$/i.test(n)) return { verb: "Typechecking", kind: "verify" };
	if (/^Build$/i.test(n)) return { verb: "Building", kind: "verify" };
	if (/^Verify$/i.test(n)) return { verb: "Verifying", kind: "verify" };
	if (/^(Test|Lint)$/i.test(n)) return { verb: "Testing", kind: "verify" };
	if (n === "Bash") {
		if (/\b(git|ls|cat|stat|pwd|which|head|tail|wc|find)\b/.test(preview ?? "")) {
			return { verb: "Checking", kind: "command" };
		}
		return { verb: "Running", kind: "command" };
	}
	if (n === "Compact") return { verb: "Compacting", kind: "command" };
	if (n === "Schedule" || n === "CronCreate" || n === "ScheduleTask" || n === "ScheduleWakeup") {
		return { verb: "Scheduling", kind: "command" };
	}
	if (n === "CronList") return { verb: "Listing crons", kind: "command" };
	if (n === "CronDelete") return { verb: "Removing cron", kind: "command" };
	return { verb: n || "Working", kind: "command" };
}

/** Compute the current live phase from the turn rows. */
export function liveActivityPhase(rows: readonly TranscriptRow[]): LiveActivityPhase | null {
	const projected = buildActivityStream(rows);
	const active = [...projected]
		.reverse()
		.find((r) => r.status === "live" && r.kind !== "thinking");
	if (!active) return null;
	if (active.kind !== "tool") {
		return {
			verb: "Working",
			kind: "command",
			reads: 0,
			searches: 0,
			gitChecks: 0,
			commands: 0,
			recovering: false,
		};
	}
	if (active.activityPhase && active.group) {
		let reads = 0;
		let searches = 0;
		let gitChecks = 0;
		let commands = 0;
		for (const entry of active.group) {
			if (entry.name === "Read") reads += 1;
			else if (["Grep", "Glob", "LS", "WebSearch"].includes(entry.name)) searches += 1;
			else if (entry.name === "Bash" && /\bgit\b/.test(entry.preview ?? "")) gitChecks += 1;
			else if (entry.name === "Bash") commands += 1;
		}
		const phaseVerb: Record<NonNullable<TranscriptRow["activityPhase"]>, string> = {
			inspect: inspectVerb(),
			edit: "Editing",
			run: "Running",
			verify: "Verifying",
			wait: "Waiting",
			review: "Reviewing",
		};
		return {
			verb: phaseVerb[active.activityPhase],
			kind:
				active.activityPhase === "edit"
					? "edit"
					: active.activityPhase === "verify"
						? "verify"
						: active.activityPhase === "inspect"
							? "inspect"
							: "command",
			target: active.preview,
			reads,
			searches,
			gitChecks,
			commands,
			recovering: false,
		};
	}
	const { verb, kind } = liveVerbFor(active.name, active.preview);
	let reads = 0;
	let searches = 0;
	let gitChecks = 0;
	let commands = 0;
	for (let i = projected.length - 1; i >= 0; i--) {
		const r = projected[i]!;
		if (r.kind !== "tool") break;
		const n = r.name ?? "";
		if (n === "Read") reads += 1;
		else if (n === "Grep" || n === "Glob" || n === "LS" || n === "WebSearch") searches += 1;
		else if (n === "Bash" && /\bgit\b/.test(r.preview ?? "")) gitChecks += 1;
		else if (n === "Bash") commands += 1;
		else break;
	}
	const recovering =
		projected.some((r) => r.kind === "tool" && r.status === "error") && active.status === "live";
	const preview = active.preview?.trim().split("\n")[0];
	const singleOp = reads + searches + gitChecks + commands <= 1;
	return {
		verb,
		kind,
		target: singleOp && kind !== "read" && kind !== "search" ? preview : undefined,
		reads,
		searches,
		gitChecks,
		commands,
		recovering,
	};
}

/** Count additions/deletions from a bounded unified-diff string. */
const OMITTED_DIFF_COUNTS_RE = /^\[diff preview omitted:[^\]]*\(\+(\d+)\s+-(\d+)\)\]$/;

export function parseDiffCounts(diff: string | undefined): { add: number; del: number } {
	if (!diff) return { add: 0, del: 0 };
	const omitted = OMITTED_DIFF_COUNTS_RE.exec(diff.trim());
	if (omitted) {
		return {
			add: Number.parseInt(omitted[1] ?? "0", 10) || 0,
			del: Number.parseInt(omitted[2] ?? "0", 10) || 0,
		};
	}
	let add = 0;
	let del = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) add += 1;
		else if (line.startsWith("-")) del += 1;
	}
	return { add, del };
}

/** Compact `+X -Y` edit-stat fragment: additions green, deletions red. */
export function editStatFragment(
	counts: { add: number; del: number },
	theme: Theme,
): string {
	if (counts.add === 0 && counts.del === 0) return "";
	const parts: string[] = [];
	if (counts.add > 0) parts.push(paint(`+${counts.add}`, theme.toolOk));
	if (counts.del > 0) parts.push(paint(`-${counts.del}`, theme.toolError));
	return parts.join(" ");
}

function exploreVerb(names: string[]): string {
	if (names.every((name) => name === "Grep" || name === "Glob")) return "Searched";
	if (names.every((name) => name === "Read")) return "Read";
	return "Explored";
}

function genericGroupVerb(names: string[]): string {
	if (names.every((name) => name === "Bash")) return "Ran";
	if (names.every((name) => EDIT_TOOLS.has(name))) return "Edited";
	return "Tools";
}

function isStandaloneTool(name: string): boolean {
	return STANDALONE_TOOLS.has(name) || name.startsWith("mcp__zeus__");
}

/** Consecutive tool rows collapse into a single card with a tree-diagram of entries. */
export function groupExplorationRows(rows: TranscriptRow[]): TranscriptRow[] {
	const grouped: TranscriptRow[] = [];
	for (let i = 0; i < rows.length; ) {
		const first = rows[i]!;
		if (first.kind !== "tool") {
			grouped.push(first);
			i += 1;
			continue;
		}
		const run: TranscriptRow[] = [];
		while (i < rows.length) {
			const current = rows[i]!;
			if (current.kind !== "tool") break;
			if (isStandaloneTool(current.name ?? "")) break;
			run.push(current);
			i += 1;
		}
		if (run.length === 0) {
			grouped.push(first);
			i += 1;
			continue;
		}
		if (run.length === 1) {
			grouped.push(run[0]!);
			continue;
		}
		const family = run.every((m) => EXPLORATION_TOOLS.has(m.name ?? ""))
			? EXPLORATION_TOOLS
			: run.every((m) => DELEGATION_TOOLS.has(m.name ?? ""))
				? DELEGATION_TOOLS
				: run.every((m) => MONITORING_TOOLS.has(m.name ?? ""))
					? MONITORING_TOOLS
					: undefined;
		const status: "live" | "complete" | "error" = run.some((m) => m.status === "live")
			? "live"
			: run.some((m) => m.status === "error")
				? "error"
				: "complete";
		grouped.push({
			...first,
			id: `group-${first.id}`,
			revision: first.revision + 1,
			status,
			name:
				family === EXPLORATION_TOOLS
					? exploreVerb(run.map((m) => m.name ?? ""))
					: family === DELEGATION_TOOLS
						? "Agents"
						: family === MONITORING_TOOLS
							? "Monitored"
							: genericGroupVerb(run.map((m) => m.name ?? "")),
			preview: undefined,
			diff: undefined,
			planItems: undefined,
			group: run.map((m) => ({
				name: m.name ?? "tool",
				preview: m.preview,
				status: m.status,
				resultLineCount: m.content.trim()
					? m.content.replace(/\r/g, "").split("\n").length
					: 0,
			})),
		});
	}
	return grouped;
}

export function groupCountsLine(group: NonNullable<TranscriptRow["group"]>): string {
	let reads = 0;
	let searches = 0;
	let gitChecks = 0;
	let commands = 0;
	for (const e of group) {
		const n = e.name;
		if (n === "Read") reads += 1;
		else if (n === "Grep" || n === "Glob" || n === "LS" || n === "WebSearch") searches += 1;
		else if (n === "Bash" && /\bgit\b/.test(e.preview ?? "")) gitChecks += 1;
		else commands += 1;
	}
	return formatCountsParts(reads, searches, gitChecks, commands);
}

function formatCountsParts(
	reads: number,
	searches: number,
	gitChecks: number,
	commands: number,
): string {
	const parts: string[] = [];
	if (reads > 0) parts.push(`${reads} file${reads === 1 ? "" : "s"} read`);
	if (searches > 0) parts.push(`${searches} search${searches === 1 ? "" : "es"}`);
	if (gitChecks > 0) parts.push(`${gitChecks} git check${gitChecks === 1 ? "" : "s"}`);
	if (commands > 0) parts.push(`${commands} command${commands === 1 ? "" : "s"}`);
	return parts.join(" · ");
}

export function activityDetailLabel(name: string): string {
	if (name === "Read") return "Read";
	if (name === "Grep" || name === "Glob") return "Search";
	if (name === "WebSearch") return "Search web";
	if (name === "LS") return "List";
	if (name === "Bash") return "Run";
	if (name === "WebFetch") return "Fetch";
	if (name === "Write") return "Create";
	if (["Edit", "MultiEdit", "NotebookEdit"].includes(name)) return "Edit";
	if (/^(?:update_plan|TodoWrite|TaskUpdate)$/i.test(name)) return "Updated plan";
	if (name === "AskUserQuestion") return "Asked";
	if (/^(?:view_image|ViewImage)$/i.test(name)) return "Viewed image";
	if (name === "Agent" || name === "Zeus") return "Delegated";
	if (/^(?:Test|Typecheck|Verify|Build|Lint)$/i.test(name)) return "Check";
	return name;
}

/** Counters accumulated within one semantic phase. */
export function activityCountsLine(row: TranscriptRow, theme?: Theme): string {
	const group = row.group ?? [];
	if (row.activityPhase === "edit") {
		const files = new Set(group.map((entry) => entry.preview).filter(Boolean)).size || group.length;
		let add = 0;
		let del = 0;
		for (const detail of row.activityDetails ?? []) {
			const counts = parseDiffCounts(detail.diff);
			add += counts.add;
			del += counts.del;
		}
		const parts = [paint(`${files} file${files === 1 ? "" : "s"} changed`, theme?.system)];
		if (add > 0) parts.push(paint(`+${add}`, theme?.toolOk));
		if (del > 0) parts.push(paint(`−${del}`, theme?.toolError));
		return parts.join(" · ");
	}
	if (row.activityPhase === "verify") {
		const checks = group.length;
		return `${checks} check${checks === 1 ? "" : "s"}`;
	}
	return groupCountsLine(group);
}

function liveToolElapsed(entry: ToolOverlayView["entries"][number], nowMs: number): string {
	if (entry.status !== "live" || entry.startedAt === undefined) return "";
	return formatWholeSecondsClock(Math.max(0, nowMs - entry.startedAt));
}

function liveToolSilence(entry: ToolOverlayView["entries"][number], nowMs: number): string {
	if (entry.status !== "live" || entry.startedAt === undefined) return "";
	const quietSince = entry.lastOutputAt ?? entry.startedAt;
	const quietMs = Math.max(0, nowMs - quietSince);
	if (quietMs < 15_000) return "";
	return `no output for ${formatWholeSecondsClock(quietMs)}`;
}

function overlayOutputTail(output: string): string[] {
	const tail = output.slice(-MAX_OVERLAY_OUTPUT_CHARS);
	return tail.split("\n").map((line) => sanitizeTextLine(stripVTControlCharacters(line)));
}

/** Compact one-line lifecycle indicator for the latest tool. */
export function renderActivityBar(
	overlay: ToolOverlayView,
	width: number,
	theme: Theme,
): string[] {
	if (!overlay.visible || overlay.entries.length === 0) return [];
	const entry = overlay.entries[overlay.entries.length - 1]!;
	const mark = entry.status === "live" ? "●" : entry.status === "error" ? "✗" : "✓";
	const color =
		entry.status === "error"
			? theme.toolError
			: entry.status === "complete"
				? theme.toolOk
				: theme.toolRunning;
	const verb = entry.status === "live" ? "running" : entry.status === "error" ? "failed" : "done";
	const preview = entry.preview?.trim().split("\n")[0] ?? "";
	const text = `${paintBold(mark, color)} ${paintBold(entry.name, theme.toolName ?? theme.assistant)}${preview ? ` ${paint(preview, theme.system)}` : ""} ${paint(verb, theme.system)}`;
	return [fitAnsi(text, Math.max(1, width))];
}

function isPinnedCdCommand(preview: string): boolean {
	return /(?:^|[&;|]\s*)(?:cd|pushd)(?:\s|$)/.test(preview.trim());
}

function pinnedCdTarget(preview: string): string {
	const m = /(?:^|[&;|]\s*)(?:cd|pushd)\s+("[^"]+"|'[^']+'|[^\s&;|]+)/.exec(preview.trim());
	return m ? m[1]!.replace(/^['"]|['"]$/g, "") : "";
}

function shortenHomePath(s: string): string {
	const home = homedir();
	if (!home) return s;
	if (s === home) return "~";
	return s.split(`${home}/`).join("~/");
}

/** Always-visible shell affordance for live `cd` commands. */
export function renderShellCommandRail(
	overlay: ToolOverlayView | undefined,
	width: number,
	theme: Theme,
	nowMs = Date.now(),
): string[] {
	const entry = [...(overlay?.entries ?? [])]
		.reverse()
		.find((candidate) => candidate.status === "live" && candidate.name === "Bash");
	if (!entry || shellPreviewExpired(overlay, entry.startedAt, nowMs)) return [];
	const preview = entry.preview?.trim();
	if (!preview || !isPinnedCdCommand(preview.split("\n")[0] ?? "")) return [];
	const target = shortenHomePath(pinnedCdTarget(preview));
	const dir = target ? ` ${paintBold(target, theme.toolTarget ?? theme.assistant)}` : "";
	const elapsed = liveToolElapsed(entry, nowMs);
	const meta = paint(`running${elapsed ? ` · ${elapsed}` : ""}`, theme.toolMeta ?? theme.system);
	const head = `${paintBold("⠿", theme.toolRunning)} ${paintBold("Bash", theme.toolName ?? theme.assistant)}${dir} ${meta}`;
	const prompt = paint("$", theme.toolTarget ?? theme.system);
	const bodyWidth = Math.max(1, width - 4);
	const wrapped = preview
		.split("\n")
		.flatMap((line) => wrapLine(paint(shortenHomePath(line), theme.system), bodyWidth));
	const shown = wrapped.slice(0, SHELL_RAIL_MAX_COMMAND_LINES);
	if (wrapped.length > shown.length) {
		const extra = wrapped.length - shown.length;
		const more = paint(` +${extra} ${extra === 1 ? "line" : "lines"}`, theme.system);
		const full = shown[shown.length - 1]!;
		const cut = truncateAnsi(full, Math.max(1, bodyWidth - 13));
		const ellipsis = ansiVisibleWidth(cut) < ansiVisibleWidth(full) ? paint("…", theme.system) : "";
		shown[shown.length - 1] = `${cut}${ellipsis}${more}`;
	}
	const body = shown.map((line, i) =>
		i === 0 ? `  ${paint("└", theme.system)} ${prompt} ${line}` : `      ${line}`,
	);
	const hint = `  ${paint("ctrl+b for details · ctrl+g to background", theme.toolMeta ?? theme.system)}`;
	return bandLines(
		[fitAnsi(head, Math.max(1, width)), ...body.map((l) => fitAnsi(l, Math.max(1, width))), hint],
		width,
		theme,
		TOOL_OVERLAY_PENDING_BG,
	);
}

function hazardStripe(width: number, theme: Theme): string {
	const bg = colorToAnsi(theme.toolError, true);
	const fg = colorToAnsi("rgb(0,0,0)");
	const cell = `${bg}${fg}▚${RESET}`;
	return cell.repeat(width);
}

/** Verbose opt-in tool overlay retained for Ctrl+B inspection. */
export function renderToolOverlay(
	overlay: ToolOverlayView,
	width: number,
	theme: Theme,
	maxHeight: number,
	nowMs = Date.now(),
): string[] {
	if (!overlay.visible || overlay.entries.length === 0) return [];
	const body: string[] = [];
	const groups: Array<typeof overlay.entries> = [];
	for (const entry of overlay.entries) {
		const previous = groups[groups.length - 1];
		const previousEntry = previous?.[0];
		if (
			previousEntry &&
			previousEntry.name === entry.name &&
			previousEntry.preview === entry.preview
		) {
			previous.push(entry);
		} else {
			groups.push([entry]);
		}
	}
	for (const group of groups) {
		const representative = group[group.length - 1]!;
		const hasError = group.some((entry) => entry.status === "error");
		const hasLive = group.some((entry) => entry.status === "live");
		const mark = hasError ? "✗" : hasLive ? "●" : "✓";
		const color = hasError ? theme.toolError : hasLive ? theme.toolRunning : theme.toolOk;
		const preview = representative.preview?.trim().split("\n")[0] ?? "";
		const elapsed = hasLive ? liveToolElapsed(representative, nowMs) : "";
		const silence = hasLive ? liveToolSilence(representative, nowMs) : "";
		const verb = hasError
			? "failed"
			: hasLive
				? `running${elapsed ? ` · ${elapsed}` : ""}${silence ? ` · ${silence}` : ""}`
				: "done";
		const count = group.length > 1 ? paint(` (${group.length} calls)`, theme.system) : "";
		body.push(
			`${paint("├─", theme.system)} ${paintBold(mark, color)} ${paintBold(representative.name, theme.toolName ?? theme.assistant)}${preview ? ` ${paint(preview, theme.syntaxString ?? theme.system)}` : ""}${paint(` (${verb})`, theme.system)}${count}`,
		);
		for (let entryIndex = 0; entryIndex < group.length; entryIndex++) {
			const entry = group[entryIndex]!;
			const outputLines = overlayOutputTail(entry.output);
			const branch = entryIndex === group.length - 1 ? "└─" : "├─";
			for (let lineIndex = 0; lineIndex < outputLines.length; lineIndex++) {
				const continuation = lineIndex === outputLines.length - 1 ? "  " : "│ ";
				const line = outputLines[lineIndex]!;
				body.push(paint(`${branch} ${continuation}${line}`, toolOutputColor(line, theme.system)));
			}
		}
	}
	const allError =
		overlay.entries.length > 0 && overlay.entries.every((e) => e.status === "error");
	const background = overlay.entries.some((e) => e.status === "live")
		? TOOL_OVERLAY_PENDING_BG
		: allError
			? TOOL_OVERLAY_ERROR_BG
			: TOOL_OVERLAY_SUCCESS_BG;
	const bodyLines =
		allError && theme.presentation === "eva"
			? [hazardStripe(Math.max(1, width), theme), ...body.map((line) => fitAnsi(line, Math.max(1, width)))]
			: body.map((line) => fitAnsi(line, Math.max(1, width)));
	return bandLines(bodyLines, width, theme, background).slice(-Math.max(1, maxHeight));
}

function renderWorkingShimmer(label: string, elapsedMs: number): string {
	const chars = [...label];
	const padding = 10;
	const sweepMs = 2_000;
	const period = chars.length + padding * 2;
	const center = Math.floor(((elapsedMs % sweepMs) / sweepMs) * period) - padding;
	const bandHalfWidth = 5;
	const base: [number, number, number] = [104, 104, 112];
	const bright: [number, number, number] = [232, 232, 237];
	return chars
		.map((char, index) => {
			const distance = Math.abs(index - center);
			const t =
				distance <= bandHalfWidth
					? 0.5 * (1 + Math.cos(Math.PI * (distance / bandHalfWidth)))
					: 0;
			const mix = (i: number) => Math.round(base[i]! + (bright[i]! - base[i]!) * t);
			return paint(char, `rgb(${mix(0)},${mix(1)},${mix(2)})`);
		})
		.join("");
}

/** Compact LIVE execution status above the composer. */
export function renderActivity(
	state: Pick<ViewState, "busy"> &
		Partial<Pick<ViewState, "busyElapsedMs" | "animationTimeMs" | "themeName" | "rows" | "toolOverlay">>,
	width: number,
	theme: Theme,
): string[] {
	if (!state.busy) return [];
	const elapsedMs = Math.max(0, state.busyElapsedMs ?? 0);
	const animationMs = Math.max(0, state.animationTimeMs ?? elapsedMs);
	const frames = spinnerFrames(state.themeName ?? theme.name);
	const spinner =
		frames.length > 1
			? (frames[Math.floor(elapsedMs / BRAILLE_SPINNER_TICK_MS) % frames.length] ?? "●")
			: "●";
	const overlayEntry = [...(state.toolOverlay?.entries ?? [])]
		.reverse()
		.find((entry) => entry.status === "live" && entry.name === "Bash");
	const overlayPhase = overlayEntry
		? (() => {
				const { verb, kind } = liveVerbFor(overlayEntry.name, overlayEntry.preview);
				return {
					verb,
					kind,
					target: overlayEntry.preview?.trim().split("\n")[0],
					reads: 0,
					searches: 0,
					gitChecks: 0,
					commands: 1,
					recovering: false,
				} satisfies LiveActivityPhase;
			})()
		: null;
	const phase = liveActivityPhase(state.rows ?? []) ?? overlayPhase;
	let verb: string;
	let _kind: ActivityKind = "command";
	let target: string | undefined;
	if (phase) {
		verb = phase.recovering ? "Recovering" : phase.verb;
		_kind = phase.recovering ? "warning" : phase.kind;
		target = phase.target;
	} else {
		verb = "Working";
	}
	let label = target ? `${verb} ${target}` : verb;
	const STALLED_AFTER_S = 60;
	const STALL_ROTATE = ["still at it", "working through it", "on it"] as const;
	const stalledTier =
		elapsedMs >= 180_000 ? 2 : elapsedMs >= 120_000 ? 1 : elapsedMs >= STALLED_AFTER_S * 1000 ? 0 : -1;
	const stallSuffix =
		stalledTier === 0
			? STALL_ROTATE[Math.floor((elapsedMs - STALLED_AFTER_S * 1000) / 20_000) % STALL_ROTATE.length]!
			: stalledTier === 1
				? "taking a while"
				: stalledTier === 2
					? "longer than usual · Esc to interrupt"
					: "";
	const stalled = stalledTier >= 0;
	if (stalled) label = `${label} · ${stallSuffix}`;
	const available = Math.max(1, width - 12);
	if (label.length > available) label = `${label.slice(0, Math.max(1, available - 1))}…`;
	const elapsedLabel =
		elapsedMs < 60_000
			? `${(elapsedMs / 1000).toFixed(1)}s`
			: `${Math.floor(elapsedMs / 60_000)}:${String(Math.floor((elapsedMs % 60_000) / 1000)).padStart(2, "0")}`;
	const markerColor = stalled ? theme.permission : activityColor(_kind, "live", theme);
	const textColor = stalled ? theme.permission : theme.assistant;
	const providerWorking = phase === null && !stalled;
	const marker = providerWorking ? "●" : spinner;
	const shellTarget =
		theme.name === "aurora" &&
		target &&
		(overlayEntry?.preview?.trim().split("\n")[0] === target ||
			state.rows?.some(
				(row) =>
					row.status === "live" &&
					((row.name === "Bash" && row.preview?.trim().split("\n")[0] === target) ||
						row.group?.some((entry) => entry.name === "Bash" && entry.preview === target)),
			));
	const labelText = providerWorking
		? renderWorkingShimmer(label, animationMs)
		: shellTarget && label.startsWith(`${verb} `)
			? `${paintBold(verb, theme.assistant)} ${highlightShellCommand(label.slice(verb.length + 1), theme)}`
			: paintBold(label.replace(/…$/, ""), textColor);
	const line = `${paintBold(marker, markerColor)} ${labelText}${paint(` · ${elapsedLabel}`, theme.system)}`;
	const out = wrapLine(line, width);
	if (phase) {
		const counts = formatCountsParts(phase.reads, phase.searches, phase.gitChecks, phase.commands);
		if (counts) out.push(...wrapLine(paint(`  ${counts}`, theme.system), width));
	}
	return out;
}
