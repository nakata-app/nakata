import { inspectVerb, inspectVerbPast } from "../agent/activity.ts";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import type { ActivityPhase } from "../types/core.ts";
import { humanArgHint } from "./shared/reducer.ts";

export type ActivityPhaseKey =
	| "inspect"
	| "edit"
	| "run"
	| "verify"
	| "wait"
	| "review";

// A grouped activity with more members than this collapses to its summary line
// (title + counts) by default, so a discovery-heavy turn does not flood the
// transcript with a long tree of Read/Search/Run rows. Edit groups stay open
// regardless (their change cards must remain visible); Ctrl+O still folds the
// whole tool family on demand.
const AUTO_COLLAPSE_GROUP_MEMBERS = 6;

const STANDALONE = new Set([
	"Plan",
	"TodoWrite",
	"update_plan",
	"AskUserQuestion",
	"Compact",
	"Schedule",
	"CronCreate",
	"CronList",
	"CronDelete",
	"ScheduleTask",
	"ScheduleWakeup",
]);
const INSPECT = new Set(["Read", "LS", "Grep", "Glob", "WebSearch", "WebFetch"]);
const EDIT = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const VERIFY = /^(?:Test|Typecheck|Verify|Build|Lint)$/i;

export function activityPhaseForTool(name = "", preview = ""): ActivityPhaseKey {
	if (INSPECT.has(name)) return "inspect";
	if (EDIT.has(name)) return "edit";
	if (VERIFY.test(name)) return "verify";
	if (/^(?:Wait|Sleep|TaskOutput|BashOutput)$/i.test(name)) return "wait";
	if (/^(?:Review|Diff)$/i.test(name)) return "review";
	if (name === "Bash") {
		if (/\b(?:cd|git\s+(?:status|diff|log|show)|rg|grep|find|ls|cat|head|tail|pwd|stat|wc|which)\b/i.test(preview)) {
			return "inspect";
		}
		if (/\b(?:test|vitest|jest|bun\s+test|pnpm\s+test|npm\s+test|tsc|typecheck|lint|build|clippy|cargo\s+check)\b/i.test(preview)) {
			return "verify";
		}
	}
	return "run";
}

/** Backend narration uses the provider-neutral ActivityPhase vocabulary while
 * grouped TUI rows use shorter presentation keys. Never cast between them: an
 * explicit translation keeps same-phase narration merged and makes a real
 * backend phase transition close the previous group. */
function activityPhaseForNarration(phase: ActivityPhase | undefined): ActivityPhaseKey | undefined {
	switch (phase) {
		case "investigating": return "inspect";
		case "implementing": return "edit";
		case "verifying": return "verify";
		case "recovering": return "wait";
		case "finalizing": return "review";
		case undefined: return undefined;
	}
}

/** A git/status/ls-style shell inspection reads as "Checking" — shared
 *  vocabulary with liveVerbFor so the live bar and the timeline agree. */
const CHECK_CMD = /\b(?:git|ls|cat|stat|pwd|which|head|tail|wc|find)\b/;

/** Content-sensitive investigation title [present, past]. The verb varies by
 *  WHAT the burst consists of (reads vs searches vs web vs mixed), never by
 *  time: the same ongoing work keeps the same label (the old time-based
 *  rotation read as inconsistent), but different kinds of investigation get
 *  their own verb. All-Read → Reading, search-only → Searching, web →
 *  Researching, shell checks → Checking, anything else → Inspecting. */
function inspectTitleFor(rows: readonly TranscriptRow[]): [string, string] | undefined {
	if (rows.length === 0) return undefined;
	const names = rows.map((row) => row.name);
	if (names.every((n) => n === "Read")) return ["Reading", "Read"];
	if (names.every((n) => n === "Grep" || n === "Glob")) return ["Searching", "Searched"];
	if (names.every((n) => n === "WebSearch" || n === "WebFetch")) return ["Researching", "Researched"];
	if (rows.every((row) => row.name === "Bash" && CHECK_CMD.test(row.preview ?? "")))
		return ["Checking", "Checked"];
	if (names.every((n) => n === "Read" || n === "Grep" || n === "Glob" || n === "LS" || n === "WebSearch" || n === "WebFetch"))
		return ["Exploring", "Explored"];
	return undefined;
}

function phaseTitle(
	phase: ActivityPhaseKey,
	complete: boolean,
	rows: readonly TranscriptRow[] = [],
): string {
	const titles: Record<ActivityPhaseKey, [string, string]> = {
		inspect: [inspectVerb(), inspectVerbPast()],
		edit: ["Editing", "Edited"],
		run: ["Running", "Ran"],
		verify: ["Verifying", "Verified"],
		wait: ["Waiting", "Waited"],
		review: ["Reviewing", "Reviewed"],
	};
	if (phase === "inspect") {
		const inspectTitle = inspectTitleFor(rows);
		if (inspectTitle) return complete ? inspectTitle[1] : inspectTitle[0];
	}
	return titles[phase][complete ? 1 : 0];
}

function publicTarget(rows: readonly TranscriptRow[]): string | undefined {
	const isWireSend = rows.every(
		(row) => row.name === "WireSend" || row.name === "mcp__wire__wire_send",
	);
	const values = rows
		.map((row) => {
			const line = row.preview?.trim().split("\n")[0] ?? "";
			if (!line) return "";
			return line.startsWith("{") || line.startsWith("[") ? humanArgHint(line) : line;
		})
		.filter(Boolean);
	if (values.length === 0) return undefined;
	const cap = isWireSend ? Number.POSITIVE_INFINITY : 96;
	if (values.length === 1) return values[0]!.slice(0, cap);
	const paths = values.filter((value) => /[/.]/.test(value) && !/\s/.test(value));
	if (paths.length === values.length) {
		const parts = paths[0]!.split("/").filter(Boolean);
		return parts.at(-2) ?? parts.at(-1);
	}
	if (new Set(values).size === 1) return values[0]!.slice(0, cap);
	return undefined;
}

function extractMemberSummary(row: TranscriptRow): string | undefined {
	if (row.name === "BashOutput") {
		if (row.status === "live") return "waiting";
		const content = row.content ?? "";
		if (/^Status:\s*running\b/im.test(content)) {
			return /^--- std(?:out|err)\b/m.test(content) ? "running · output" : "running";
		}
		const exitMatch = content.match(/^Status:\s*exited\s*\(code\s*(\d+)\)/im);
		if (exitMatch) return `exit ${exitMatch[1]}`;
		const killMatch = content.match(/^Status:\s*killed\s*\(([^)]+)\)/im);
		if (killMatch) return `killed ${killMatch[1]}`;
		if (/^Status:\s*exited\s*\(spawn error\)/im.test(content)) return "spawn error";
		return undefined;
	}
	if (row.name === "Bash") {
		if (row.status === "live") return "running";
		const content = row.content ?? "";
		const bgMatch = content.match(
			/^(?:Started|Detached to|Long command auto-detached as) background process (bg_[a-z0-9]+)(?: \(([^)\n]+)\))?/i,
		);
		if (bgMatch) return `bg ${bgMatch[2] ?? bgMatch[1]}`;
		if (row.status === "error") {
			const exitMatch = content.match(/^Exit code (\S+)/i);
			if (exitMatch) return `exit ${exitMatch[1]}`;
		}
	}
	return undefined;
}

function projectTools(rows: TranscriptRow[], phase: ActivityPhaseKey, close = false, toolCollapseExplicit = false): TranscriptRow {
	const first = rows[0]!;
	const actors = [...new Set(rows.map((row) => row.actor).filter((actor): actor is string => Boolean(actor)))];
	const actor = actors.length === 1 ? actors[0] : undefined;
	// Wait groups (BashOutput polls) flicker without this guard: each poll
	// row completes as soon as its result returns, so between two polls the
	// group would flip "Waiting" -> "Waited" -> "Waiting" at poll cadence
	// while the bg process is still running. The process itself is still
	// live exactly when the LATEST poll result shows "Status: running",
	// so keep the group live (and titled "Waiting") until that changes.
	const lastBgPoll = [...rows].reverse().find(
		(row) => row.name === "BashOutput" && row.status !== "live",
	);
	const lastBgPollStillRunning =
		lastBgPoll !== undefined && /^Status:\s*running\b/im.test(lastBgPoll.content ?? "");
	const status = !close && (rows.some((row) => row.status === "live") || lastBgPollStillRunning)
		? "live"
		: rows.some((row) => row.status === "error")
			? "error"
			: "complete";
	const complete = status !== "live";
	const target = publicTarget(rows);
	const isBashGroup = rows.every((row) => row.name === "Bash");
	const isWaitGroup = phase === "wait";
	return {
		...first,
		id: `activity-${first.id}`,
		revision: rows.reduce((sum, row) => sum + row.revision, 0),
		status,
		name: `@activity:${phase}`,
		actor,
		preview: target,
		diff: undefined,
		planItems: undefined,
		// A phase whose members carry edit diffs opens expanded so the change
		// cards are visible by default (same default as standalone edit rows).
		// Pure Bash groups stay open while live or errored, then auto-fold when
		// completed until the operator expands them on demand.
		// Background-output / wait polls stay folded to one quiet summary line
		// unless errored or explicitly opened, preventing repeated bg_XXXX boxes.
		// Long non-edit groups auto-collapse to their summary line so a burst of
		// Read/Search/Run rows does not flood the transcript; Ctrl+O still folds
		// the whole tool family on demand.
		collapsed: rows.some((row) => row.diff)
			? false
			: toolCollapseExplicit
				? first.collapsed !== false
				: isBashGroup
					? status !== "error"
					: isWaitGroup
						? status !== "error"
						: rows.length > AUTO_COLLAPSE_GROUP_MEMBERS
							? true
							: first.collapsed !== false,
		activityPhase: phase,
		activityTitle: `${actor ? `${actor} · ` : ""}${phaseTitle(phase, complete, rows)}${target ? ` ${target}` : ""}`,
		activityDetails: rows.map((row) => ({
			id: row.id,
			name: row.name ?? "tool",
			preview: row.preview,
			status: row.status,
			content: row.content.slice(-1_000),
			diff: row.diff,
		})),
		group: rows.map((row) => {
			const isWireSendRow = row.name === "WireSend" || row.name === "mcp__wire__wire_send";
			return {
				name: row.name ?? "tool",
				preview: row.preview,
				status: row.status,
				resultLineCount: row.content.trim() ? row.content.split("\n").length : 0,
				durationMs: row.durationMs,
				summary: extractMemberSummary(row),
				output: isWireSendRow && row.content.trim()
					? row.content
					: row.name === "Bash" && row.content.trim()
						? row.content.slice(-1_000)
						: undefined,
				// Carry each member's +/- diff so the expanded band can render the
				// change card under its own row (edit diffs must stay visible in
				// groups, same as standalone tool rows).
				diff: row.diff,
			};
		}),
	};
}

interface ActivityCheckpoint {
	inIdx: number;
	outLen: number;
}

interface ActivityStreamCacheEntry {
	toolCollapseExplicit: boolean;
	includeThinking: boolean;
	inRows: TranscriptRow[];
	inRevs: Int32Array;
	inCollapsed: Int8Array;
	inStatuses: string[];
	inContents: string[];
	inDiffs: (string | undefined)[];
	inNames: (string | undefined)[];
	inPreviews: (string | undefined)[];
	inActors: (string | undefined)[];
	inPhases: (string | undefined)[];
	inDurations: (number | undefined)[];
	inImportances: (string | undefined)[];
	inPlanItems: (TranscriptRow["planItems"])[];
	inAttachments: (TranscriptRow["attachments"])[];
	out: TranscriptRow[];
	checkpoints: ActivityCheckpoint[];
}

const activityStreamCache: ActivityStreamCacheEntry[] = [];
const ACTIVITY_CACHE_MAX = 4;

function rowMatchesCache(cache: ActivityStreamCacheEntry, i: number, row: TranscriptRow): boolean {
	const fold = row.collapsed === undefined ? -1 : row.collapsed ? 1 : 0;
	return (
		row === cache.inRows[i] &&
		row.revision === cache.inRevs[i] &&
		fold === cache.inCollapsed[i] &&
		row.status === cache.inStatuses[i] &&
		row.content === cache.inContents[i] &&
		row.diff === cache.inDiffs[i] &&
		row.name === cache.inNames[i] &&
		row.preview === cache.inPreviews[i] &&
		row.actor === cache.inActors[i] &&
		row.phase === cache.inPhases[i] &&
		row.durationMs === cache.inDurations[i] &&
		row.importance === cache.inImportances[i] &&
		row.planItems === cache.inPlanItems[i] &&
		row.attachments === cache.inAttachments[i]
	);
}

/**
 * Project low-level transcript events into a semantic live activity timeline.
 *
 * ACTIVITY PRESENTATION INVARIANT: provider reasoning (`thinking` rows) is NOT
 * rendered as verbatim conversational prose. Within one uninterrupted work
 * phase, repeated reasoning + tool events collapse into ONE mutable semantic
 * activity group whose counters accumulate; only a real phase transition
 * (inspect → edit → verify) or a conversational boundary (user/assistant text)
 * starts a new settled row. Standalone provider reasoning is deliberately not a
 * transcript item: the live Working status owns that otherwise-empty interval.
 * Tool rows remain the source of truth; this is a bounded O(n) presentation
 * projection.
 */
export function buildActivityStream(
	rows: readonly TranscriptRow[],
	opts?: { toolCollapseExplicit?: boolean; includeThinking?: boolean },
): TranscriptRow[] {
	const toolCollapseExplicit = opts?.toolCollapseExplicit ?? false;
	const includeThinking = opts?.includeThinking ?? false;
	// Most settled histories are ordinary user/assistant/system rows. They need
	// no projection, so retain the source array and avoid allocating a second
	// 8k-entry display list on every viewport frame.
	let projects = false;
	for (let i = 0; i < rows.length; i++) {
		const kind = rows[i]!.kind;
		if (kind === "tool" || kind === "activity" || kind === "thinking") {
			projects = true;
			break;
		}
	}
	if (!projects) return rows as TranscriptRow[];

	let cacheIdx = -1;
	for (let c = 0; c < activityStreamCache.length; c += 1) {
		const entry = activityStreamCache[c]!;
		if (entry.toolCollapseExplicit === toolCollapseExplicit && entry.includeThinking === includeThinking) {
			cacheIdx = c;
			break;
		}
	}
	const prevCache = cacheIdx >= 0 ? activityStreamCache[cacheIdx] : undefined;
	let startInIdx = 0;
	let out: TranscriptRow[] = [];
	let checkpoints: ActivityCheckpoint[] = [];

	if (prevCache) {
		const minLen = Math.min(rows.length, prevCache.inRows.length);
		let firstDiff = 0;
		while (firstDiff < minLen && rowMatchesCache(prevCache, firstDiff, rows[firstDiff]!)) {
			firstDiff += 1;
		}
		if (firstDiff === rows.length && rows.length === prevCache.inRows.length) {
			return prevCache.out;
		}
		// Find latest clean boundary checkpoint strictly at or before firstDiff.
		let bestCp: ActivityCheckpoint | undefined;
		const cps = prevCache.checkpoints;
		let lo = 0;
		let hi = cps.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (cps[mid]!.inIdx <= firstDiff) lo = mid + 1;
			else hi = mid;
		}
		if (lo > 0) bestCp = cps[lo - 1];
		if (bestCp && bestCp.inIdx > 0) {
			startInIdx = bestCp.inIdx;
			out = prevCache.out.slice(0, bestCp.outLen);
			checkpoints = cps.slice(0, lo);
		}
	}

	let tools: TranscriptRow[] = [];
	let phase: ActivityPhaseKey | null = null;
	let pendingThinking: TranscriptRow[] = [];
	let thinkingStartedBeforeTools = false;
	// One work phase owns ONE narration row: same-phase narration separated by
	// tool steps updates that row in place instead of stacking permanent
	// paragraphs. A phase transition or conversational boundary starts fresh.
	let narration: { index: number; phase: ActivityPhaseKey } | null = null;
	const emitNarration = (row: TranscriptRow, phaseKey: ActivityPhaseKey | undefined): void => {
		if (phaseKey && narration && narration.phase === phaseKey) {
			const previous = out[narration.index];
			if (previous?.kind === "activity") {
				out[narration.index] = {
					...row,
					createdAt: previous.createdAt,
					revision: previous.revision + 1,
					importance:
						previous.importance === "major" || row.importance === "major"
							? "major"
							: row.importance,
				};
				return;
			}
		}
		out.push(row);
		narration = phaseKey ? { index: out.length - 1, phase: phaseKey } : null;
	};

	const mergePendingThinking = (): TranscriptRow | null => {
		if (pendingThinking.length === 0) return null;
		const merged: TranscriptRow = { ...pendingThinking[0]! };
		if (pendingThinking.some((r) => r.reasoningOnly)) merged.reasoningOnly = true;
		if (pendingThinking.some((r) => r.collapsed === false)) merged.collapsed = false;
		if (pendingThinking.length > 1) {
			merged.content = pendingThinking
				.map((r) => r.content.trim())
				.filter((c) => c.length > 0)
				.join("\n")
				.slice(-4_000);
			const last = pendingThinking.at(-1)!;
			merged.revision = pendingThinking.reduce((sum, r) => sum + r.revision, 0);
			const sumDuration = pendingThinking.reduce((sum, r) => sum + (r.durationMs ?? 0), 0);
			const spanDuration = (last.createdAt ?? 0) - (merged.createdAt ?? 0) + (last.durationMs ?? 0);
			const duration = Math.max(sumDuration, spanDuration);
			if (duration > 0) merged.durationMs = duration;
		}
		if (pendingThinking.some((r) => r.status === "live")) {
			merged.status = "live";
		}
		return merged;
	};

	const flushThinking = () => {
		const merged = mergePendingThinking();
		if (merged) out.push(merged);
		pendingThinking = [];
		thinkingStartedBeforeTools = false;
	};

	const flushTools = (close = false) => {
		const hasLiveThinking = pendingThinking.some((r) => r.status === "live");
		const emitThinkingFirst = thinkingStartedBeforeTools && !hasLiveThinking;
		if (emitThinkingFirst) flushThinking();
		if (tools.length > 0 && phase) out.push(projectTools(tools, phase, close, toolCollapseExplicit));
		tools = [];
		phase = null;
		narration = null;
		if (!emitThinkingFirst) flushThinking();
	};
	const flushBoundary = (close = true) => {
		if (tools.length > 0) {
			flushTools(close);
		} else {
			flushThinking();
		}
	};

	for (let i = startInIdx; i < rows.length; i += 1) {
		const row = rows[i]!;
		if (row.kind === "thinking") {
			if (!includeThinking) {
				continue;
			}
			if (pendingThinking.length === 0) {
				thinkingStartedBeforeTools = tools.length === 0;
			}
			pendingThinking.push(row);
			continue;
		}
		if (row.kind === "tool" && row.actor) {
			// External peers are operators, not hidden sub-steps of the local model.
			// Keep every peer tool call as its own normal TUI tool row so the human
			// can watch Read → Grep → Edit → Bash/output exactly as it happens.
			// Grouping these into one semantic "Checked/Edited" band hid the actual
			// tool flow and made peer execution look like a Git summary.
			flushBoundary();
			out.push({
				...row,
				activityPhase: activityPhaseForTool(row.name, row.preview),
			});
			narration = null;
			checkpoints.push({ inIdx: i + 1, outLen: out.length });
			continue;
		}
		if (row.kind === "tool" && !STANDALONE.has(row.name ?? "")) {
			// A concrete action opens/extends the work phase:
			// reasoning→search→reasoning→read stays ONE activity group.
			const nextPhase = activityPhaseForTool(row.name, row.preview);
			if (phase && nextPhase !== phase) {
				flushTools(true);
			}
			phase = nextPhase;
			tools.push(row);
			// Failures stay prominent and end the phase; a retry becomes a new item.
			if (row.status === "error") {
				flushTools();
				checkpoints.push({ inIdx: i + 1, outLen: out.length });
			}
			continue;
		}
		// A same-phase NARRATION row is part of the work it describes, not a
		// conversational boundary: "Ayarları okuyorum." between two inspect tools
		// must NOT split them into permanent per-tool groups. Emit it in place
		// WITHOUT closing the open phase; only a phase change (or no open phase)
		// falls through to the conversational boundary path.
		if (row.kind === "activity") {
			const rowPhase = activityPhaseForNarration(row.phase);
			if (phase && (!rowPhase || rowPhase === phase)) {
				emitNarration(row, rowPhase);
				continue;
			}
		}
		// A conversational row (user/assistant) or standalone row is a real
		// boundary: close any open phase, then emit.
		flushBoundary();
		out.push(row);
		const boundaryPhase = row.kind === "activity" ? activityPhaseForNarration(row.phase) : undefined;
		narration = boundaryPhase ? { index: out.length - 1, phase: boundaryPhase } : null;
		if (!narration) {
			checkpoints.push({ inIdx: i + 1, outLen: out.length });
		}
	}
	// End of stream: keep a still-running trailing phase live so the active row
	// reflects in-progress work instead of prematurely reading as complete.
	flushBoundary(false);

	const n = rows.length;
	const inRows = new Array<TranscriptRow>(n);
	const inRevs = new Int32Array(n);
	const inCollapsed = new Int8Array(n);
	const inStatuses = new Array<string>(n);
	const inContents = new Array<string>(n);
	const inDiffs = new Array<string | undefined>(n);
	const inNames = new Array<string | undefined>(n);
	const inPreviews = new Array<string | undefined>(n);
	const inActors = new Array<string | undefined>(n);
	const inPhases = new Array<string | undefined>(n);
	const inDurations = new Array<number | undefined>(n);
	const inImportances = new Array<string | undefined>(n);
	const inPlanItems = new Array<TranscriptRow["planItems"]>(n);
	const inAttachments = new Array<TranscriptRow["attachments"]>(n);

	for (let i = 0; i < n; i += 1) {
		const r = rows[i]!;
		inRows[i] = r;
		inRevs[i] = r.revision;
		inCollapsed[i] = r.collapsed === undefined ? -1 : r.collapsed ? 1 : 0;
		inStatuses[i] = r.status;
		inContents[i] = r.content;
		inDiffs[i] = r.diff;
		inNames[i] = r.name;
		inPreviews[i] = r.preview;
		inActors[i] = r.actor;
		inPhases[i] = r.phase;
		inDurations[i] = r.durationMs;
		inImportances[i] = r.importance;
		inPlanItems[i] = r.planItems;
		inAttachments[i] = r.attachments;
	}

	const nextEntry: ActivityStreamCacheEntry = {
		toolCollapseExplicit,
		includeThinking,
		inRows,
		inRevs,
		inCollapsed,
		inStatuses,
		inContents,
		inDiffs,
		inNames,
		inPreviews,
		inActors,
		inPhases,
		inDurations,
		inImportances,
		inPlanItems,
		inAttachments,
		out,
		checkpoints,
	};
	if (cacheIdx >= 0) {
		activityStreamCache[cacheIdx] = nextEntry;
	} else {
		if (activityStreamCache.length >= ACTIVITY_CACHE_MAX) activityStreamCache.shift();
		activityStreamCache.push(nextEntry);
	}

	return out;
}
