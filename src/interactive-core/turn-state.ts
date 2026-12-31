import { BoundedStreamBuffer } from "./stream-buffer.ts";
import type { ActivityPhase } from "../types/core.ts";

export interface TranscriptAttachment {
	kind: "image" | "video";
	name: string;
	mediaType: string;
	path?: string;
	width?: number;
	height?: number;
	sizeBytes?: number;
	durationSec?: number;
	codec?: string;
	container?: string;
	/** Small base64 thumbnail (kitty/iTerm2 inline preview) for image
	 *  attachments. Kept tiny (~few KB) so view state stays bounded. */
	thumbnailBase64?: string;
}

export type TurnEvent = (
	| { type: "text"; content: string }
	| { type: "thinking"; content: string }
	| { type: "finish"; messageBoundary?: boolean }
	| { type: "system"; content: string; isError: boolean; dismissOnEsc?: boolean }
	| { type: "user"; content: string; attachments?: TranscriptAttachment[]; steered?: boolean }
	| {
			type: "tool_start";
			id: string;
			name: string;
			actor?: string;
			preview?: string;
			diff?: string;
			planItems?: Array<{ text: string; status: string }>;
	  }
	| {
			type: "tool_finish";
			id: string;
			content: string;
			isError: boolean;
	  }
	| { type: "tool_output"; id: string; chunk: string }
	| {
			type: "activity";
			id?: string;
			message: string;
			phase?: ActivityPhase;
			importance?: "major" | "quiet";
	  }) & { createdAt?: number };

/** Max chars of LIVE partial tool output kept on a running tool row. The sealed
 *  tool_finish replaces the content; this cap only bounds the transient stream
 *  so a chatty Bash cannot grow the transcript unbounded mid-run. */
export const MAX_TOOL_LIVE_CHARS = 6_000;

/**
 * Resolve terminal carriage returns (`\r`) in a streaming or sealed buffer so
 * tqdm / git / curl in-place progress bars overwrite the current line instead
 * of stacking or leaking raw `\r` bytes into TUI cards.
 *
 * A trailing bare `\r` is retained only when `preserveTrailingCr` is true
 * (streaming mode), so the next chunk overwrites that line without blanking
 * the visible progress between frames; display paths pass `false`.
 */
export function resolveTerminalCarriageReturns(text: string, preserveTrailingCr = false): string {
	if (!text.includes("\r")) return text;
	const normalized = text.replace(/\r\n/g, "\n");
	if (!normalized.includes("\r")) return normalized;
	const lines = normalized.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!line.includes("\r")) continue;
		const parts = line.split("\r");
		const endsWithCr = parts[parts.length - 1] === "";
		let visible = "";
		for (let j = parts.length - 1; j >= 0; j--) {
			if (parts[j]!.length > 0) {
				visible = parts[j]!;
				break;
			}
		}
		lines[i] = preserveTrailingCr && endsWithCr && i === lines.length - 1 && visible ? `${visible}\r` : visible;
	}
	return lines.join("\n");
}

/** Append a streaming chunk to a live tool buffer with terminal `\r` semantics. */
export function applyTerminalChunk(prev: string, chunk: string): string {
	if (!chunk) return prev;
	const combined = prev + chunk;
	return combined.includes("\r") ? resolveTerminalCarriageReturns(combined, true) : combined;
}

export interface TranscriptRow {
	id: string;
	revision: number;
	kind: "assistant" | "thinking" | "tool" | "system" | "user" | "activity";
	content: string;
	status: "live" | "complete" | "error";
	createdAt?: number;
	name?: string;
	/** Optional external actor label, e.g. ChatGPT Peer. */
	actor?: string;
	/** Human-readable salient tool argument (command, path, query, etc.). */
	preview?: string;
	/** Bounded edit-family +/- preview, derived from the tool input. */
	diff?: string;
	planItems?: Array<{ text: string; status: string }>;
	attachments?: TranscriptAttachment[];
	durationMs?: number;
	/** View-level fold state: collapsed rows render as a header only. */
	collapsed?: boolean;
	/** TERMINAL REASONING: this turn ended with provider reasoning but produced NO
	 *  assistant prose, so this block is the model's only output. Set by turn-state
	 *  at `finish` (never by the model) so the transcript can say outright that no
	 *  white answer was emitted — otherwise the operator cannot tell "the answer
	 *  never came" from "still thinking". */
	reasoningOnly?: boolean;
	/** Esc dismisses this system row (and its user row) from the transcript. */
	dismissOnEsc?: boolean;
	/** Queued mid-turn steering folded into the conversation: renders with a
	 *  ↳ + status-dot lead instead of a plain prompt. */
	steered?: boolean;
	/** Narrated activity-stream row: the model's brief public interstitial text
	 *  (channel extraction) plus the deterministic factual phase (derived from
	 *  tool events, never from model claims). Set by the adapter from the
	 *  engine's `activity` event; never by the model directly. */
	phase?: ActivityPhase;
	/** Display weight of the narration: "major" = labelled beat, "quiet" = dim
	 *  aside (no header). */
	importance?: "major" | "quiet";
	/** Semantic activity projection. These fields are filled by the TUI activity
	 * model, not persisted by turn-state. Stable ids derive from the first source
	 * row, so live updates preserve expansion and selection. */
	activityPhase?: "inspect" | "edit" | "run" | "verify" | "wait" | "review";
	activityTitle?: string;
	activityDetails?: Array<{
		id: string;
		name: string;
		preview?: string;
		status: "live" | "complete" | "error";
		content?: string;
		diff?: string;
	}>;
	/** View-level exploration/activity grouping. Filled by the view layer,
	 * never by turn-state. */
	group?: Array<{
		name: string;
		preview?: string;
		status: "live" | "complete" | "error";
		resultLineCount?: number;
		durationMs?: number;
		summary?: string;
		output?: string;
		/** Edit-family +/- diff, carried so the expanded activity band can render
		 *  the change card for the member it belongs to (parity with standalone
		 *  tool rows, where the diff renders by default). */
		diff?: string;
	}>;
	/** View-level multi-agent diff-ownership summary for the edited file, filled
	 *  by the view/entry layer from REAL git-diff + lock-registry evidence (see
	 *  src/tui2/ownership.ts). Never set by turn-state itself. When present on an
	 *  Edit row, the timeline shows a compact `N mine · M peer hunks` line and
	 *  expands to the MINE/PEER tree. Typed structurally to avoid a turn-state →
	 *  tui2 import cycle; shape matches FileOwnershipSummary. */
	ownership?: {
		file: string;
		mine: unknown[];
		peers: unknown[];
		unknown: unknown[];
		targetConflict?: unknown;
		lock: { state: "free" | "mine" | "peer" | "stale"; holder?: string };
	};
}

export interface TurnSnapshot {
	/** Latest checklist remains available after its transcript row is retired. */
	pinnedPlan?: TranscriptRow;
	version: number;
	rows: TranscriptRow[];
	hiddenRows: number;
	/** Permanent edit tally; survives transcript trimming. */
	sessionDiff: { add: number; del: number };
}

export interface TurnState {
	apply(event: TurnEvent): number;
	snapshot(): TurnSnapshot;
	/** Drop the visible conversation and its edit tally for a fresh session. */
	clear(options?: { preserveSessionDiff?: boolean }): number;
	/** Toggle fold state for all rows of a kind (thinking/tool). */
	toggleCollapsed(kind: "thinking" | "tool"): number;
	/** Toggle one source row by stable id. Activity projections inherit the fold
	 * state of their first source row, so this survives live reconciliation. */
	toggleRowCollapsed(id: string): number;
	/** Set and remember fold state, including for rows created later. */
	setCollapsed(kind: "thinking" | "tool", collapsed: boolean): number;
	/** True once the operator explicitly folded/unfolded the tool family. */
	readonly toolCollapseExplicit: boolean;
	/** True while reasoning/thinking blocks are collapsed (default on boot/clear). */
	readonly thinkingCollapsed: boolean;
	/** Ctrl+T (legacy TUI parity): render the full retained transcript while the
	 * storage window stays bounded; call again (or clear) to restore the hot tail. */
	setShowAll(showAll: boolean): number;
	/** Esc right after a dismissible command output (legacy TUI parity): drop the
	 *  last system row (marked dismissOnEsc) and the user row that produced it. */
	dismissLastCommandOutput(): number;
	/** Unpin the plan card once every item on it is "completed". The card only
	 *  ever unpins on an empty planItems array (see the tool_start/tool_finish
	 *  handlers below); a finished checklist keeps a non-empty, all-completed
	 *  array, so without this it stays pinned forever once the model stops
	 *  calling TodoWrite. No-op if nothing is pinned or an item is still open. */
	unpinCompletedPlan(): number;
	/** Drop every system row whose content starts with `prefix`. */
	removeSystemRows(prefix: string): number;
}

const OMITTED_DIFF_COUNTS_RE = /^\[diff preview omitted:[^\]]*\(\+(\d+)\s+-(\d+)\)\]$/;

export function mergeSessionDiff(
	toolDiff: { add: number; del: number } | undefined,
	codeChanges: { added: number; removed: number } | undefined,
): { add: number; del: number } {
	return {
		add: Math.max(toolDiff?.add ?? 0, codeChanges?.added ?? 0),
		del: Math.max(toolDiff?.del ?? 0, codeChanges?.removed ?? 0),
	};
}

export function createTurnState(options: {
	maxRows: number;
	maxLiveTextBytes: number;
	maxTranscriptBytes?: number;
	now?: () => number;
}): TurnState {
	const rows: TranscriptRow[] = [];
	const toolRows = new Map<string, TranscriptRow>();
	let pinnedPlan: TranscriptRow | undefined;
	const toolDiffCounts = new Map<string, { add: number; del: number }>();
	let sessionDiff = { add: 0, del: 0 };
	// Reasoning within one provider response may suspend its text buffer.
	// A tool call seals it: the next provider response belongs AFTER the tools.
	let liveAssistant:
		| { row: TranscriptRow; buffer: BoundedStreamBuffer }
		| undefined;
	let liveThinking:
		| { row: TranscriptRow; buffer: BoundedStreamBuffer; startedAt: number }
		| undefined;
	let nextRowId = 1;
	let version = 0;
	let hiddenRows = 0;
	// Rows trimmed out of the bounded window are RETIRED here instead of being
	// dropped, so "scroll up to the very top" / Ctrl+T can bring them back. The
	// old code shift()'d them into the void, which is why manual scroll bottomed
	// out early and the oldest messages were unreachable. Capped so a marathon
	// session cannot balloon RSS: past the cap the truly-oldest retired row is
	// discarded for good (and still counted in hiddenRows).
	const retiredRows: TranscriptRow[] = [];
	const RETIRED_CAP = Math.max(2000, options.maxRows * 8);
	// Ctrl+T controls visibility only. Rows keep retiring into the bounded
	// retired window while full-history mode is open, so leaving Ctrl+T enabled
	// during a long stream cannot disable the TUI's memory limits.
	let showAll = false;
	// tool: false = tool bodies start OPEN with a bounded preview (a few output
	// lines), so the user always sees SOMETHING; Ctrl+O toggles the full body.
	// thinking: true = reasoning starts COLLAPSED (operator preference: thinking
	// kapalı başlasın); Ctrl+P / /thinking folds it on demand.
	const collapsedDefaults = { thinking: true, tool: false };
	let toolCollapseExplicit = false;

	function setCollapsedState(kind: "thinking" | "tool", collapsed: boolean): boolean {
		let changed = collapsedDefaults[kind] !== collapsed;
		collapsedDefaults[kind] = collapsed;
		if (kind === "tool" && !toolCollapseExplicit) {
			toolCollapseExplicit = true;
			changed = true;
		}
		for (const row of [...rows, ...retiredRows]) {
			if (row.kind !== kind || row.collapsed === collapsed) continue;
			row.collapsed = collapsed;
			row.revision += 1;
			changed = true;
		}
		return changed;
	}

	function countDiff(diff: string): { add: number; del: number } {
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
			if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
			if (line.startsWith("+")) add += 1;
			else if (line.startsWith("-")) del += 1;
		}
		return { add, del };
	}

	function recordToolDiff(id: string, diff: string | undefined): void {
		if (!diff) return;
		const next = countDiff(diff);
		const previous = toolDiffCounts.get(id) ?? { add: 0, del: 0 };
		toolDiffCounts.set(id, next);
		sessionDiff = {
			add: sessionDiff.add - previous.add + next.add,
			del: sessionDiff.del - previous.del + next.del,
		};
	}

	const rowByteSizes = new Map<TranscriptRow, number>();
	let cachedTranscriptBytes = 0;

	function rowBytes(row: TranscriptRow): number {
		let bytes =
			liveAssistant?.row === row
				? liveAssistant.buffer.byteLength
				: liveThinking?.row === row
					? liveThinking.buffer.byteLength
					: Buffer.byteLength(row.content, "utf8");
		if (row.name) bytes += Buffer.byteLength(row.name, "utf8");
		if (row.preview) bytes += Buffer.byteLength(row.preview, "utf8");
		if (row.diff) bytes += Buffer.byteLength(row.diff, "utf8");
		if (row.planItems) {
			for (const item of row.planItems) {
				bytes += Buffer.byteLength(item.text, "utf8");
				bytes += Buffer.byteLength(item.status, "utf8");
			}
		}
		if (row.attachments?.length) {
			bytes += Buffer.byteLength(JSON.stringify(row.attachments), "utf8");
		}
		return bytes;
	}

	function updateRowBytes(row: TranscriptRow): void {
		const next = rowBytes(row);
		const prev = rowByteSizes.get(row);
		if (prev === undefined) {
			cachedTranscriptBytes += next;
			rowByteSizes.set(row, next);
		} else if (next !== prev) {
			cachedTranscriptBytes += next - prev;
			rowByteSizes.set(row, next);
		}
	}

	function removeRowBytes(row: TranscriptRow): void {
		const prev = rowByteSizes.get(row);
		if (prev !== undefined) {
			cachedTranscriptBytes -= prev;
			rowByteSizes.delete(row);
		}
	}

	function transcriptBytes(): number {
		return cachedTranscriptBytes;
	}

	function appendLiveTail(buffer: BoundedStreamBuffer, content: string): void {
		try {
			buffer.append(content);
			return;
		} catch {
			// The live viewport is a rolling tail, not a reason to abort a valid
			// long model response. Persistence is owned by runQuery; only this
			// presentation buffer is clipped.
			const bytes = Buffer.from(buffer.value() + content, "utf8");
			let tail = bytes
				.subarray(Math.max(0, bytes.length - options.maxLiveTextBytes))
				.toString("utf8")
				.replace(/^\uFFFD/, "");
			while (Buffer.byteLength(tail, "utf8") > options.maxLiveTextBytes) {
				tail = tail.slice(1);
			}
			buffer.clear();
			if (tail) buffer.append(tail);
		}
	}

	function trimRows() {
		const byteLimit = options.maxTranscriptBytes ?? Number.POSITIVE_INFINITY;
		while (
			rows.length > 1 &&
			(rows.length > options.maxRows || transcriptBytes() > byteLimit)
		) {
			if (rows[0]?.status === "live") break;
			const removed = rows.shift()!;
			removeRowBytes(removed);
			hiddenRows += 1;
			// Retire (do not destroy) so manual scroll / showAll can reach it again.
			retiredRows.push(removed);
			if (retiredRows.length > RETIRED_CAP) retiredRows.shift();
			for (const [toolId, row] of toolRows) {
				if (row === removed) toolRows.delete(toolId);
			}
		}
	}

	function sealAssistant() {
		if (!liveAssistant) return;
		const row = liveAssistant.row;
		row.content = liveAssistant.buffer.finish();
		row.status = "complete";
		row.revision += 1;
		liveAssistant = undefined;
		updateRowBytes(row);
	}

	// A turn whose last CONTENT row is provider reasoning and which produced no
	// assistant prose is the one case where the grey thinking block IS the model's
	// whole output (deepseek-v4-flash answers inside its reasoning channel). Flag
	// it so the view states that instead of leaving the operator to guess whether
	// the white answer is merely missing. Called at `finish`, AFTER the terminal
	// system row — so verdict/narration rows are skipped and the scan walks back to
	// the turn's `user` boundary.
	function markTerminalReasoning(): boolean {
		let last: TranscriptRow | undefined;
		for (let i = rows.length - 1; i >= 0; i -= 1) {
			const row = rows[i]!;
			if (row.kind === "user") break;
			if (row.kind === "system" || row.kind === "activity") continue;
			last = row;
			break;
		}
		if (!last || last.kind !== "thinking") return false;
		if (last.content.trim() === "" || last.reasoningOnly) return false;
		for (let i = rows.length - 1; i >= 0; i -= 1) {
			const row = rows[i]!;
			if (row.kind === "user") break;
			// A white answer exists in this turn: nothing is ambiguous.
			if (row.kind === "assistant" && row.content.trim() !== "") return false;
		}
		last.reasoningOnly = true;
		last.revision += 1;
		return true;
	}

	// A tool call, reasoning or a system notice may interrupt prose, but it
	// must NOT split an assistant sentence. The row stays live (content is
	// committed so far for the chunked render) and the next text fragment
	// resumes into the SAME row above the tool/thinking cards. Interleaved
	// tool turns lay out this way — no
	// broken second row appears below the tool card.
	function suspendAssistant() {
		if (!liveAssistant) return;
		liveAssistant.row.content = liveAssistant.buffer.value();
		liveAssistant.row.revision += 1;
	}

	function sealThinking() {
		if (!liveThinking) return;
		const row = liveThinking.row;
		row.content = liveThinking.buffer.finish();
		row.status = "complete";
		row.durationMs = Math.max(
			0,
			(options.now ?? Date.now)() - liveThinking.startedAt,
		);
		row.revision += 1;
		liveThinking = undefined;
		updateRowBytes(row);
	}

	function appendThinking(content: string, createdAt?: number) {
		// Reasoning inside one provider response may interrupt a sentence.
		// Resume its text in the same row, just as after a tool call.
		suspendAssistant();
		if (!liveThinking) {
			const startedAt = createdAt ?? (options.now ?? Date.now)();
			const row: TranscriptRow = {
				id: `thinking-${nextRowId++}`,
				revision: 0,
				kind: "thinking",
				content: "",
				status: "live",
				createdAt: startedAt,
				collapsed: collapsedDefaults.thinking,
			};
			rows.push(row);
			liveThinking = {
				row,
				buffer: new BoundedStreamBuffer({
					maxBytes: options.maxLiveTextBytes,
					maxFragments: options.maxLiveTextBytes,
				}),
				startedAt,
			};
		}
		appendLiveTail(liveThinking.buffer, content);
		liveThinking.row.revision += 1;
		updateRowBytes(liveThinking.row);
		trimRows();
	}

	function appendAssistant(content: string, createdAt?: number) {
		sealThinking();
		if (!liveAssistant) {
			const row: TranscriptRow = {
				id: `row-${nextRowId++}`,
				revision: 0,
				kind: "assistant",
				content: "",
				status: "live",
				createdAt: createdAt ?? (options.now ?? Date.now)(),
			};
			rows.push(row);
			rowByteSizes.set(row, 0);
			liveAssistant = {
				row,
				buffer: new BoundedStreamBuffer({
					maxBytes: options.maxLiveTextBytes,
					maxFragments: options.maxLiveTextBytes,
				}),
			};
			trimRows();
		}
		appendLiveTail(liveAssistant.buffer, content);
		liveAssistant.row.revision += 1;
		updateRowBytes(liveAssistant.row);
		trimRows();
	}

	function appendSystem(
		content: string,
		isError: boolean,
		createdAt?: number,
		dismissOnEsc?: boolean,
	) {
		sealThinking();
		// A notification is not an assistant message boundary, even when it
		// reports an error that the ongoing run can recover from.
		suspendAssistant();
		const row: TranscriptRow = {
			id: `system-${nextRowId++}`,
			revision: 0,
			kind: "system",
			content,
			status: isError ? "error" : "complete",
			createdAt: createdAt ?? (options.now ?? Date.now)(),
			...(dismissOnEsc ? { dismissOnEsc: true } : {}),
		};
		rows.push(row);
		updateRowBytes(row);
		trimRows();
	}

	function appendUser(
		content: string,
		createdAt?: number,
		attachments?: TranscriptAttachment[],
		steered = false,
	) {
		sealThinking();
		sealAssistant();
		const row: TranscriptRow = {
			id: `user-${nextRowId++}`,
			revision: 0,
			kind: "user",
			content,
			status: "complete",
			createdAt: createdAt ?? (options.now ?? Date.now)(),
			...(attachments?.length ? { attachments: attachments.map((item) => ({ ...item })) } : {}),
			...(steered ? { steered: true } : {}),
		};
		rows.push(row);
		updateRowBytes(row);
		trimRows();
	}

	return {
		apply(event) {
			let changed = false;
			switch (event.type) {
				case "text":
					if (event.content.length === 0) break;
					appendAssistant(event.content, event.createdAt);
					changed = true;
					break;
				case "thinking":
					if (event.content.length === 0) break;
					appendThinking(event.content, event.createdAt);
					changed = true;
					break;
				case "system":
					if (event.content.length === 0) break;
					appendSystem(
						event.content,
						event.isError,
						event.createdAt,
						event.dismissOnEsc,
					);
					changed = true;
					break;
				case "user":
					if (event.content.length === 0) break;
					appendUser(event.content, event.createdAt, event.attachments, event.steered);
					changed = true;
					break;
				case "finish":
					if (event.messageBoundary) {
						// The provider finished its tool-call message. Its next text
						// belongs below the completed tool cards.
						changed = liveAssistant !== undefined;
						sealAssistant();
						break;
					}
					changed = liveThinking !== undefined || liveAssistant !== undefined;
					sealThinking();
					sealAssistant();
					// Runs after the seal so both rows carry their final content.
					if (markTerminalReasoning()) changed = true;
					break;
				case "tool_start": {
					// A tool call suspends (not finalizes) assistant prose: the row's
					// text is committed so far and its status settles, but the same
					// logical row is retained so text after the tool_result resumes
					// into it. This keeps one sentence from being split across a tool
					// card. Thinking has no resume semantics, so it is sealed normally.
					sealThinking();
					suspendAssistant();
					const existing = toolRows.get(event.id);
					if (existing) {
						existing.name = event.name;
						existing.actor = event.actor;
						existing.preview = event.preview;
						existing.diff = event.diff;
						existing.planItems = event.planItems;
						if (event.planItems) pinnedPlan = event.planItems.length ? existing : undefined;
						existing.revision += 1;
						updateRowBytes(existing);
						recordToolDiff(event.id, event.diff);
						changed = true;
						break;
					}
					// PLAN CONSOLIDATION: update_plan / TodoWrite refresh the SAME plan
					// checklist within a turn, so a plan refresh updates the LAST plan
					// card of the CURRENT user turn in place instead of stacking a
					// second "Plan" card per call. A new user message opens a fresh
					// turn (and a fresh plan card); the checklist stays a single
					// pinned card that tracks completed (✔) / active (◐) / pending
					// (□) as the turn progresses.
					if (
						event.planItems &&
						/^(?:update_plan|TodoWrite)$/i.test(event.name)
					) {
						let planCard: TranscriptRow | undefined;
						for (let i = rows.length - 1; i >= 0; i--) {
							const row = rows[i];
							if (!row) break;
							if (row.kind === "user") break;
							if (row.kind === "tool" && row.planItems) {
								planCard = row;
								break;
							}
						}
						if (planCard) {
							planCard.planItems = event.planItems;
							pinnedPlan = event.planItems.length ? planCard : undefined;
							planCard.status = "live";
							planCard.revision += 1;
							updateRowBytes(planCard);
							// Register the refresh id so the follow-up tool_finish seals
							// the card (complete) instead of leaving it live forever —
							// a permanently-live row also blocks transcript eviction.
							toolRows.set(event.id, planCard);
							changed = true;
							break;
						}
					}
					const row: TranscriptRow = {
						id: `tool-${event.id}`,
						revision: 0,
						kind: "tool",
						content: "",
						status: "live",
						createdAt: event.createdAt ?? (options.now ?? Date.now)(),
						name: event.name,
						actor: event.actor,
						preview: event.preview,
						diff: event.diff,
						planItems: event.planItems,
						// Tool bodies start OPEN (bounded preview) so the user always
						// sees output; Ctrl+O toggles full/none. Diff-bearing tools
						// (Edit/Write) always start expanded. Once the operator has
						// explicitly folded the tool family, respect that default.
						collapsed: event.diff
							? false
							: toolCollapseExplicit
								? collapsedDefaults.tool
								: false,
					};
					rows.push(row);
					toolRows.set(event.id, row);
					if (event.planItems) pinnedPlan = event.planItems.length ? row : undefined;
					recordToolDiff(event.id, event.diff);
					updateRowBytes(row);
					trimRows();
					changed = true;
					break;
				}
				case "tool_finish": {
					const row = toolRows.get(event.id);
					if (!row) break;
					row.content = event.content;
					row.status = event.isError ? "error" : "complete";
					row.revision += 1;
					updateRowBytes(row);
					trimRows();
					changed = true;
					break;
				}
				case "tool_output": {
					// Live partial output while a tool is still running. Appended to
					// the tool row's content (bounded to the tail so a chatty process
					// cannot grow the transcript unbounded); the sealed tool_finish
					// REPLACES the content with the real (display-capped) result.
					if (!event.chunk) break;
					const row = toolRows.get(event.id);
					if (!row || row.status !== "live") break;
					const next = applyTerminalChunk(row.content, event.chunk);
					if (next.length > MAX_TOOL_LIVE_CHARS) {
						let start = next.length - MAX_TOOL_LIVE_CHARS;
						// Never start the retained tail on a low surrogate: a UTF-16 slice
						// would split an emoji/astral char in half and render a lone
						// replacement glyph.
						const code = next.charCodeAt(start);
						if (code >= 0xdc00 && code <= 0xdfff) start += 1;
						row.content = next.slice(start);
					} else {
						row.content = next;
					}
					row.revision += 1;
					updateRowBytes(row);
					changed = true;
					break;
				}
				case "activity": {
					// Narrated interstitial (narration → action). Atomic and static
					// once emitted: it precedes the tool row it describes, and the
					// held model text was never emitted as an assistant row, so it
					// renders exactly once (no duplicate body text).
					if (!event.message) break;
					const existing = event.id ? rows.find(row => row.kind === "activity" && row.id === event.id) : undefined;
					if (existing) {
						existing.content = event.message;
						existing.revision += 1;
						updateRowBytes(existing);
						changed = true;
						break;
					}
					sealThinking();
					// Suspend (not seal) the live assistant: narration is an
					// interstitial, not a message boundary. Text after the tool
					// resumes into the same logical assistant row instead of
					// opening a new paragraph below the card.
					suspendAssistant();
					const row: TranscriptRow = {
						id: event.id ?? `activity-${nextRowId++}`,
						revision: 0,
						kind: "activity",
						content: event.message,
						status: "complete",
						createdAt: event.createdAt ?? (options.now ?? Date.now)(),
						...(event.phase ? { phase: event.phase } : {}),
						...(event.importance ? { importance: event.importance } : {}),
					};
					rows.push(row);
					updateRowBytes(row);
					trimRows();
					changed = true;
					break;
				}
			}
			if (changed) version += 1;
			return version;
		},
		snapshot() {
			// When showAll is on (Ctrl+T, or manual scroll lifting the window),
			// prepend the retired rows so the full RETAINED history is reachable;
			// hiddenRows then reflects only rows discarded past the retired cap, not
			// everything ever trimmed. Normal (bounded) mode returns just `rows`, so
			// the hot render path is untouched.
			const source = showAll && retiredRows.length > 0 ? [...retiredRows, ...rows] : rows;
			const effectiveHidden = showAll ? Math.max(0, hiddenRows - retiredRows.length) : hiddenRows;
			return {
				version,
				rows: source.map(row => ({
					...row,
					content:
						liveAssistant?.row === row
							? liveAssistant.buffer.value()
							: liveThinking?.row === row
								? liveThinking.buffer.value()
							: row.content,
				})),
				...(pinnedPlan ? { pinnedPlan: { ...pinnedPlan, planItems: pinnedPlan.planItems?.map(item => ({ ...item })) } } : {}),
				hiddenRows: effectiveHidden,
				sessionDiff: { ...sessionDiff },
			};
		},
		clear(clearOptions) {
			rows.length = 0;
			retiredRows.length = 0;
			toolRows.clear();
			rowByteSizes.clear();
			cachedTranscriptBytes = 0;
			if (!clearOptions?.preserveSessionDiff) pinnedPlan = undefined;
			if (!clearOptions?.preserveSessionDiff) toolDiffCounts.clear();
			liveAssistant = undefined;
			liveThinking = undefined;
			// Every newly opened, resumed, or cleared session starts with
			// Thinking folded OFF until explicitly expanded via click or Ctrl+P.
			collapsedDefaults.thinking = true;
			if (!clearOptions?.preserveSessionDiff) sessionDiff = { add: 0, del: 0 };
			hiddenRows = 0;
			version += 1;
			return version;
		},
		toggleCollapsed(kind) {
			if (setCollapsedState(kind, !collapsedDefaults[kind])) version += 1;
			return version;
		},
		toggleRowCollapsed(id) {
			const row = rows.find((candidate) => candidate.id === id) ?? retiredRows.find((candidate) => candidate.id === id);
			if (!row || (row.kind !== "thinking" && row.kind !== "tool")) return version;
			row.collapsed = row.collapsed === false;
			row.revision += 1;
			version += 1;
			return version;
		},
		setCollapsed(kind, collapsed) {
			if (setCollapsedState(kind, collapsed)) version += 1;
			return version;
		},
		get toolCollapseExplicit() {
			return toolCollapseExplicit;
		},
		get thinkingCollapsed() {
			return collapsedDefaults.thinking;
		},
		setShowAll(next) {
			if (showAll === next) return version;
			showAll = next;
			version += 1;
			return version;
		},
		dismissLastCommandOutput() {
			// Esc right after a dismissible command output (legacy TUI parity): drop
			// the last system row (marked dismissOnEsc) and the user row that
			// produced it. Scoped to the LAST pair so an older /help is never
			// touched once anything else has been appended after it.
			const last = rows.at(-1);
			const prev = rows.at(-2);
			if (
				last &&
				last.kind === "system" &&
				last.dismissOnEsc &&
				prev &&
				prev.kind === "user"
			) {
				const removed = rows.splice(rows.length - 2, 2);
				for (const r of removed) removeRowBytes(r);
				version += 1;
			}
			return version;
		},
		removeSystemRows(prefix) {
			const before = rows.length;
			for (let i = rows.length - 1; i >= 0; i--) {
				const row = rows[i]!;
				if (row.kind === "system" && row.content.startsWith(prefix)) {
					rows.splice(i, 1);
					removeRowBytes(row);
				}
			}
			if (rows.length !== before) version += 1;
			return version;
		},
		unpinCompletedPlan() {
			if (
				pinnedPlan?.planItems?.length &&
				pinnedPlan.planItems.every((item) => item.status === "completed")
			) {
				pinnedPlan = undefined;
				version += 1;
			}
			return version;
		},
	};
}
