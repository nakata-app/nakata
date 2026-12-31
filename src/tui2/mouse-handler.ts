import type { ParsedMouse } from "../termio/parse-keypress.ts";
import {
	type ContentSpan,
	contentRowAt,
	contentSpanToScreen,
	copySelection,
	type SelectionSpan,
	selectionSpan,
} from "./mouse-selection.ts";
import { isMessageTimestampClick } from "./timestamp-hit-test.ts";
import type { SessionTabsHitMap, WireHitMap } from "./view-state.ts";

export interface MouseDragState {
	/** Where the drag started, in SCREEN coordinates (click routing uses it). */
	start: { row: number; col: number } | null;
	/** Screen projection of the selection as of the last mouse event. The view
	 *  re-projects from `contentSpan` every frame, so this is only the value the
	 *  event itself produced. */
	span: SelectionSpan | null;
	/** Content-space anchor set on press. Kept SEPARATE from `contentSpan`
	 *  because a span is normalised into reading order: once the drag reverses
	 *  direction, the span's start is the moving end, not the anchor. */
	contentAnchor: { row: number; col: number } | null;
	/** The selection anchor in content coordinates: what the highlight and the
	 *  release-time copy actually follow. It is unaffected by scrolling, which is
	 *  what keeps the selection on the same text while the wheel moves. */
	contentSpan: ContentSpan | null;
	/** The finished selection, kept in CONTENT coordinates after the button is
	 *  released so it stays on the same text while the transcript scrolls in
	 *  either direction (what a terminal's own selection does). Cleared by the
	 *  next press. Independent of the mouse mode and of the terminal. */
	held: ContentSpan | null;
	/** Last SCREEN position the drag reported (press or motion). The dragged end
	 *  is always "the text under the pointer": when the view scrolls under a
	 *  still pointer (wheel, keys, edge auto-scroll, streaming) the end is
	 *  re-derived from this, never shifted by a guessed delta. */
	pointer: { row: number; col: number } | null;
	moved: boolean;
}

/** 1-based screen rows holding transcript text in the committed frame. */
export interface TranscriptRows {
	first: number;
	last: number;
}

export const initialMouseDragState = (): MouseDragState => ({
	start: null,
	span: null,
	contentAnchor: null,
	contentSpan: null,
	held: null,
	pointer: null,
	moved: false,
});

/**
 * Mark an in-progress drag as moved after a wheel scroll.
 *
 * Scrolling during a drag changes which content rows the anchor covers, so the
 * release is a selection, not a click. Without this, press → wheel → release
 * looked like a bare click (no motion event arrived) and the anchored text was
 * silently not copied.
 */
export function markDragMoved(state: MouseDragState): MouseDragState {
	if (!state.start || state.moved) return state;
	return { ...state, moved: true };
}

/**
 * Content position of the dragged end for a pointer at `pointer` (screen). A
 * pointer above the transcript selects from the start of its first visible
 * line, one below it to the end of its last visible line, which is what a
 * terminal does when the drag leaves the text area.
 */
function pointerContentEnd(
	pointer: { row: number; col: number },
	scrollOffsetRows: number,
	rows: TranscriptRows | null | undefined,
): { row: number; col: number } {
	let { row, col } = pointer;
	if (rows && row < rows.first) {
		row = rows.first;
		col = 1;
	} else if (rows && row > rows.last) {
		row = rows.last;
		col = Number.POSITIVE_INFINITY;
	}
	return { row: contentRowAt(row, scrollOffsetRows), col };
}

/**
 * Re-derive an in-progress drag's moving end from the pointer at the CURRENT
 * scroll offset. Called whenever the view moves under a still pointer: a wheel
 * tick, a scroll key, an edge auto-scroll step, or a new layout. The anchor
 * never moves; the end crosses it freely, so scrolling past the start flips the
 * selection to the other side exactly like a terminal selection. Returns the
 * same object when nothing changed.
 */
export function retargetDragToPointer(
	state: MouseDragState,
	scrollOffsetRows: number,
	rows?: TranscriptRows | null,
): MouseDragState {
	if (!state.start || !state.contentAnchor || !state.pointer) return state;
	const span = selectionSpan(state.contentAnchor, pointerContentEnd(state.pointer, scrollOffsetRows, rows));
	const prev = state.contentSpan;
	if (prev && prev.from === span.from && prev.to === span.to && prev.fromCol === span.fromCol && prev.toCol === span.toCol) {
		return state;
	}
	return { ...state, contentSpan: span };
}

/** Carry an in-progress drag's content anchors through a layout change (see
 *  `shiftContentRow`). Monotonic, so the span never inverts. */
export function remapDragContent(state: MouseDragState, remap: (row: number) => number): MouseDragState {
	if (state.held) {
		const held = { ...state.held, from: remap(state.held.from), to: remap(state.held.to) };
		if (held.from !== state.held.from || held.to !== state.held.to) state = { ...state, held };
	}
	if (!state.contentAnchor || !state.contentSpan) return state;
	const from = remap(state.contentSpan.from);
	const to = remap(state.contentSpan.to);
	const anchorRow = remap(state.contentAnchor.row);
	if (from === state.contentSpan.from && to === state.contentSpan.to && anchorRow === state.contentAnchor.row) return state;
	return {
		...state,
		contentAnchor: { ...state.contentAnchor, row: anchorRow },
		contentSpan: { ...state.contentSpan, from, to },
	};
}

export type MouseEffect =
	| ({ type: "copy"; text: string } & SelectionSpan)
	| { type: "copy-url"; url: string }
	| { type: "interrupt" }
	| { type: "toggle-thinking" }
	| { type: "toggle-tool" }
	| { type: "toggle-wire-panel" }
	| { type: "close-wire-panel" }
	| { type: "toggle-cron-panel" }
	| { type: "wire-pick-peer"; id: string; hostname: string; target: string; fromOverlay: boolean }
	| { type: "switch-session"; id: string }
	| { type: "close-session-tab"; id: string }
	| { type: "new-session" }
	| { type: "remove-attachment"; n: number; kind: "Image" | "Video" }
	| { type: "scroll"; delta: number }
	| { type: "timestamp-cycle" }
	/** Screen row (and column) the pointer is over, or null when it left the transcript.
	 *  Drives syntax highlighting on the hovered tool-output block and wire session rows. */
	| { type: "hover"; row: number | null; col?: number };

export interface MouseHandlerDeps {
	width: number;
	plainLines: readonly string[];
	/** `maxScroll - transcriptScroll` for the committed frame: the number of
	 *  transcript rows scrolled off above the viewport. Converts screen rows into
	 *  the content rows a selection is anchored to. */
	scrollOffsetRows: number;
	overlayOpen: boolean;
	/** Full SGR tracking active: drag motion events arrive as presses with
	 * bit 0x20 set. In "select"/"off" modes the terminal owns selection and
	 * the TUI must not interpret drags. */
	fullTracking: boolean;
	/** Transcript rows of the committed frame. Clips the dragged end and the
	 *  copied text to the transcript, so a drag past its edge never picks up the
	 *  banner, composer or footer. Optional: absent means the whole frame. */
	transcriptRows?: TranscriptRows | null;
	/** Screen hit-map for the open wire session panel or wire picker overlay. */
	wireHitMap?: WireHitMap | null;
	/** Screen hit-map for the top session tab strip. */
	sessionTabsHitMap?: SessionTabsHitMap | null;
	/** Drag-select copies the plain text to the clipboard on release. Only
	 * the explicit `copy` mouse mode enables this; `full` no longer copies
	 * on selection (native terminal selection is the copy path instead). */
	copyOnSelect: boolean;
	/** Optional lazy accessor for the full plain-text transcript lines and its
	 *  content bias (`contentRow - contentBias` = 0-based line index). When a
	 *  drag spans across scrolled-off rows, release copies from this full list
	 *  instead of clipping to the current viewport. */
	getTranscriptContentLines?: (() => readonly string[]) | null;
	contentBias?: number;
}

export interface MouseHandlerResult {
	state: MouseDragState;
	effects: MouseEffect[];
}

/**
 * Extract a URL from a plain text line if present. If `col` is provided,
 * matches the URL that covers or sits within 2 columns of `col` (for easy mobile
 * tapping). If there is only one URL on the line, any click on that line matches.
 */
export function findUrlInLine(line: string, col?: number): string | null {
	const urlRegex = /(?:https?|file):\/\/[^\s<>)\]"']+/g;
	const matches: Array<{ url: string; start: number; end: number }> = [];
	let m: RegExpExecArray | null;
	while ((m = urlRegex.exec(line)) !== null) {
		const clean = m[0].replace(/[.,;:!?]+$/, "");
		matches.push({
			url: clean,
			start: m.index + 1, // 1-based column
			end: m.index + clean.length,
		});
	}
	if (matches.length === 0) return null;
	if (col !== undefined) {
		const hit = matches.find((entry) => col >= entry.start - 2 && col <= entry.end + 2);
		if (hit) return hit.url;
	}
	if (matches.length === 1) return matches[0]!.url;
	return null;
}

const HEADER_PATTERN =
	/^(?:(?:[•◇✻✦+◍◌●✓✗⠿▎◆←→◐◓◑◒⚡ϟ✧]|[\u2800-\u28FF])\s*)*(?:Thinking|Thought|Inner Voice|Lab Notes|Shadow Notes|Inspecting|Inspected|Checking|Checked|Reading|Read|Searching|Searched|Researching|Researched|Exploring|Editing|Edited|Explored|Running|Ran|Verifying|Verified|Waiting|Waited|Reviewing|Reviewed|Compact|Recap|AskUserQuestion|Tool|Bash|Shell|\$)/i;

const WIRE_FOOTER_PILL_RE =
	/(?:[●•○⚠]\s+wire(?:\s+·\s+\d+)?(?:\s+\(\d+\))?(?:\s+[▾▴])?|wire\s+[●○⚠](?:\s+\d+)?)/;
const WIRE_PRESENCE_BADGE_RE =
	/[●◈]\s+peers\s+·\s+\d+\s+online(?:\s+[▾▴])?(?:\s+Alt\+P(?:\s+(?:open|widen))?(?:\s+·\s+\/wire\s+peers)?)?/;
const SCHEDULE_STRIP_RE = /^\s*▎?\s*[⏱·]\s+(?:cron|sched|loop|wakeup|once|task)\s+·\s+/;
const SCHEDULE_FOOTER_BADGE_RE = /[⏱]\s+(?:\d+\s+(?:scheds?|crons?|tasks?|once)\b|every\s+\d+|in\s+\d+[smhd]|cron\b|loop\b|wakeup\b|once\b|task\b)/;

/** True when a click lands on the live schedule/cron strip or footer schedule badge. */
export function isScheduleTriggerClick(line: string, col: number): boolean {
	if (SCHEDULE_STRIP_RE.test(line)) return true;
	const footerMatch = SCHEDULE_FOOTER_BADGE_RE.exec(line);
	if (footerMatch) {
		const start = footerMatch.index + 1;
		const end = Math.min(line.length, footerMatch.index + 44);
		if (col >= start - 1 && col <= end + 1) return true;
	}
	return false;
}

/** True when a click at 1-based column `col` lands on the footer `• wire` pill
 *  or on the top `● peers · N online  Alt+P open` presence badge. */
export function isWireTriggerClick(line: string, col: number): boolean {
	const footerMatch = WIRE_FOOTER_PILL_RE.exec(line);
	if (footerMatch) {
		const start = footerMatch.index + 1;
		const end = footerMatch.index + footerMatch[0].length;
		if (col >= start - 1 && col <= end + 1) return true;
	}
	const badgeMatch = WIRE_PRESENCE_BADGE_RE.exec(line);
	if (badgeMatch) {
		const start = badgeMatch.index + 1;
		const end = badgeMatch.index + badgeMatch[0].length;
		if (col >= start - 1 && col <= end + 1) return true;
	}
	return false;
}

/**
 * Pure mouse-event decision core. The entry layer owns
 * the drag state and executes the returned effects; this module only decides.
 *
 * Behaviors:
 * - X10 wheel (release without a drag in progress) scrolls the transcript.
 * - Full mouse mode: a left drag selects a row span. Copy to the clipboard
 *   happens ONLY in the explicit `copy` mode (copyOnSelect). A bare click
 *   (press+release, no motion) is NEVER a selection: Termius offsets release
 *   coordinates by a row, so a click could otherwise look like a 1-row drag
 *   and clobber the clipboard. A single-row drag (motion within one row) IS
 *   a copy in `copy` mode.
 * - A press is also a click candidate: after arming the drag anchor it falls
 *   through to the click handlers (header fold, timestamp cycle, cancel zone,
 *   attachment remove).
 */
export function handleMouseEvent(
	state: MouseDragState,
	mouse: ParsedMouse,
	deps: MouseHandlerDeps,
): MouseHandlerResult {
	const effects: MouseEffect[] = [];
	const next: MouseDragState = { ...state };
	// X10 (Termius) has no 'm' terminator: wheel-up (64) and wheel-down (65)
	// carry bit 0x40. Disambiguate by drag state: a release without a drag is a
	// wheel event; standard X10 button-release (button=3, no 0x40 bit) is NOT a
	// wheel event and falls through to finish an active drag (or no-op if idle).
	if (mouse.x10 && mouse.action === "release" && (mouse.button & 0x40) !== 0 && !next.start) {
		const wheelUp = (mouse.button & 0x43) === 0x40;
		// One line per wheel tick: smooth, line-by-line scrolling (native-terminal
		// behavior). Terminals already coalesce a fast flick into
		// several ticks, so a per-tick multiplier of 3 made the transcript jump in
		// 3-line leaps instead of scrolling gently. Page-wise motion stays on
		// PageUp/PageDown (keymap), which is the intended "jump a screenful" key.
		effects.push({ type: "scroll", delta: wheelUp ? 1 : -1 });
		return { state: next, effects };
	}
	// SGR wheel (buttons 64/65) can arrive while a drag is in progress (SGR
	// motion tracking reports presses include wheel buttons). button bits 64/65
	// would otherwise be read as a left press (bit 0 clear) and RE-ANCHOR the
	// drag mid-scroll, or (wheel-down, bit 1) be ignored entirely. Route them to
	// the same scroll path as the X10 wheel, whatever the drag state is.
	// bit 6 set = wheel; wheel-down additionally has bit 0, so compare 0x41→0x40.
	// SGR wheel entries carry button bits 6..7 (64=up, 65=down); wheel-down
	// additionally has bit 0. The X10 branch above already handled its wheel form.
	if (mouse.button & 0x40) {
		const wheelUp = (mouse.button & 0x41) === 0x40;
		effects.push({ type: "scroll", delta: wheelUp ? 1 : -1 });
		return { state: next, effects };
	}
	const isLeft = (mouse.button & 0x03) === 0;
	const isMiddle = (mouse.button & 0x03) === 1;
	const isMotion = (mouse.button & 0x20) !== 0;
	// Hover with no button held. Terminals have no "motion" action: plain
	// movement arrives as press + the 0x20 motion bit, which also clears the
	// button bits — so this must be checked before the isLeft gate below.
	if (mouse.action === "press" && isMotion && !next.start) {
		effects.push({ type: "hover", row: mouse.row, col: mouse.col });
		return { state: next, effects };
	}
	// Middle-click on a session tab closes that tab from the strip (browser convention).
	if (isMiddle && mouse.action === "press" && !isMotion && !deps.overlayOpen) {
		const tabMap = deps.sessionTabsHitMap;
		if (tabMap && mouse.row === tabMap.row) {
			const hit = tabMap.items.find(
				(item) => mouse.col >= item.startCol && mouse.col <= item.endCol && item.id !== "__new__",
			);
			if (hit) {
				effects.push({ type: "close-session-tab", id: hit.id });
				return { state: next, effects };
			}
		}
	}
	const isChromePoint = (row: number, col: number): boolean => {
		const tabMap = deps.sessionTabsHitMap;
		if (tabMap && row === tabMap.row) {
			if (tabMap.items.some((item) => col >= item.startCol && col <= item.endCol)) return true;
		}
		const wireMap = deps.wireHitMap;
		if (wireMap && col >= wireMap.leftCol && col <= wireMap.rightCol) {
			if (wireMap.closeRow === row || wireMap.rows.some((entry) => entry.row === row)) return true;
		}
		const line = deps.plainLines[row - 1] ?? "";
		return isWireTriggerClick(line, col) || isScheduleTriggerClick(line, col);
	};
	const isX10ButtonRelease =
		mouse.x10 === true &&
		mouse.action === "release" &&
		(mouse.button & 0x63) === 0x03;
	if (deps.fullTracking && (isLeft || isX10ButtonRelease)) {
		if (mouse.action === "press" && !isMotion) {
			next.start = { row: mouse.row, col: mouse.col };
			next.span = isChromePoint(mouse.row, mouse.col) ? null : selectionSpan(next.start, mouse);
			// Anchor the drag to CONTENT, not to the screen row it happened on.
			next.contentAnchor = {
				row: contentRowAt(mouse.row, deps.scrollOffsetRows),
				col: mouse.col,
			};
			next.contentSpan = isChromePoint(mouse.row, mouse.col)
				? null
				: selectionSpan(next.contentAnchor, next.contentAnchor);
			next.pointer = { row: mouse.row, col: mouse.col };
			// A new press starts a new gesture: the previous selection ends here.
			next.held = null;
			next.moved = false;
			// Every tracked mode defers click effects until release. Firing them on
			// press too made a click act twice (fold on press + fold on release =
			// no visible fold at all), and it made press-vs-drag indistinguishable
			// for the click handlers. A release with no motion re-runs them once,
			// against the press coordinates.
			return { state: next, effects };
		} else if (mouse.action === "press" && isMotion && next.start && next.contentAnchor) {
			// Same-cell motion emitted by trackpads/terminals on click is NOT a drag.
			if (mouse.row === next.start.row && mouse.col === next.start.col) {
				return { state: next, effects };
			}
			// Chrome controls (tabs, wire button, wire panel) never start text selections.
			if (isChromePoint(next.start.row, next.start.col)) {
				if (mouse.row !== next.start.row || Math.abs(mouse.col - next.start.col) > 2) {
					next.moved = true;
				}
				return { state: next, effects };
			}
			next.moved = true;
			next.span = selectionSpan(next.start, mouse);
			// The dragged end is anchored to content too, so scrolling while the
			// mouse keeps moving extends the selection instead of sliding it.
			next.pointer = { row: mouse.row, col: mouse.col };
			next.contentSpan = selectionSpan(
				next.contentAnchor,
				pointerContentEnd(next.pointer, deps.scrollOffsetRows, deps.transcriptRows),
			);
			return { state: next, effects };
		} else if (mouse.action === "release" && next.start) {
			const start = next.start;
			const content = next.contentSpan;
			next.start = null;
			next.span = null;
			next.contentAnchor = null;
			next.contentSpan = null;
			next.pointer = null;
			// No motion (or tiny 1-2 cell trackpad jitter on a chrome button/tab)
			// is a click, never a selection. Re-run the click handlers against
			// the original press coordinates after clearing drag state.
			const chromeClick =
				isChromePoint(start.row, start.col) &&
				mouse.row === start.row &&
				Math.abs(mouse.col - start.col) <= 2;
			if (!next.moved || chromeClick) {
				next.moved = false;
				mouse = { ...mouse, action: "press", row: start.row, col: start.col, button: 0 };
			} else {
				next.moved = false;
				next.held = content; // finished selection stays on its text while scrolling, in every mouse mode
					if (!deps.copyOnSelect) return { state: next, effects };
				// Project the content anchor onto the frame as it is NOW and copy
				// exactly what the highlight covers. There is no frame-identity
				// guard any more: the old one compared screen rows captured at press
				// time and therefore dropped the copy whenever the transcript had
				// scrolled or streamed during the drag — the "selection does not
				// stick" symptom. WYSIWYG is the guarantee now.
				const firstRow = deps.transcriptRows?.first ?? 1;
				const lastRow = deps.transcriptRows?.last ?? deps.plainLines.length;
				const span = content
					? contentSpanToScreen(content, deps.scrollOffsetRows, firstRow, lastRow)
					: selectionSpan(start, mouse);
				if (
					content &&
					deps.getTranscriptContentLines &&
					deps.contentBias !== undefined &&
					(content.from - deps.scrollOffsetRows < firstRow ||
						content.to - deps.scrollOffsetRows > lastRow)
				) {
					const allLines = deps.getTranscriptContentLines();
					const fullSpan: SelectionSpan = {
						from: content.from - deps.contentBias + 1,
						to: content.to - deps.contentBias + 1,
						...(content.fromCol !== undefined ? { fromCol: content.fromCol } : {}),
						...(content.toCol !== undefined ? { toCol: content.toCol } : {}),
					};
					const text = copySelection(allLines, fullSpan);
					if (text) {
						effects.push({
							type: "copy",
							text,
							...(span ?? { from: firstRow, to: lastRow }),
						});
						return { state: next, effects };
					}
				}
				if (!span) return { state: next, effects };
				const text = copySelection(deps.plainLines, span);
				if (text) effects.push({ type: "copy", text, ...span });
				return { state: next, effects };
			}
		}
	}
	// Motion is never a click. With any-motion tracking (1003) a no-button
	// move while a stale drag anchor is set would otherwise reach the click
	// handlers below (header fold, timestamp cycle, overlay cancel zone).
	if (mouse.action !== "press" || isMotion) return { state: next, effects };
	const plainLine = deps.plainLines[mouse.row - 1] ?? "";
	// Interactive Wire session panel (right-hand dock or modal picker):
	// checked BEFORE the generic overlayOpen gate so clicking any live session
	// works in both wide dock mode and narrow-screen picker mode.
	const wireMap = deps.wireHitMap;
	if (wireMap && mouse.col >= wireMap.leftCol && mouse.col <= wireMap.rightCol) {
		const picked = wireMap.rows.find((entry) => entry.row === mouse.row);
		if (picked) {
			effects.push({
				type: "wire-pick-peer",
				id: picked.id,
				hostname: picked.hostname,
				target: picked.target,
				fromOverlay: wireMap.kind === "picker",
			});
			return { state: next, effects };
		}
		if (wireMap.closeRow > 0 && mouse.row === wireMap.closeRow) {
			effects.push({ type: "close-wire-panel" });
			return { state: next, effects };
		}
	}
	if (deps.overlayOpen) {
		// Allow clicking the footer wire pill again to dismiss an open wire picker.
		if (wireMap?.kind === "picker" && isWireTriggerClick(plainLine, mouse.col)) {
			effects.push({ type: "toggle-wire-panel" });
			return { state: next, effects };
		}
		// Cancel zone: click in the top-right corner closes the overlay
		// (same behavior as Esc/interrupt). Other clicks stay no-ops so the
		// timestamp-click flow is untouched.
		if (mouse.col >= deps.width - 3 && mouse.row <= 2) {
			effects.push({ type: "interrupt" });
		}
		return { state: next, effects };
	}
	if (isWireTriggerClick(plainLine, mouse.col)) {
		effects.push({ type: "toggle-wire-panel" });
		return { state: next, effects };
	}
	if (isScheduleTriggerClick(plainLine, mouse.col)) {
		effects.push({ type: "toggle-cron-panel" });
		return { state: next, effects };
	}
	const tabMap = deps.sessionTabsHitMap;
	if (tabMap && mouse.row === tabMap.row) {
		const hit = tabMap.items.find((item) => mouse.col >= item.startCol && mouse.col <= item.endCol);
		if (hit) {
			if (hit.action === "close") {
				effects.push({ type: "close-session-tab", id: hit.id });
			} else if (hit.action === "new" || hit.id === "__new__") {
				effects.push({ type: "new-session" });
			} else if (!hit.active) {
				effects.push({ type: "switch-session", id: hit.id });
			}
			return { state: next, effects };
		}
	}
	// Attachment remove handle (TUI1 parity): a row ending with "[× remove]"
	// is the title of an image/video card. Strip its [Image #N]/[Video #N]
	// placeholder from the composer; reconcileAttachments renumbers the rest.
	// mouse.row is 1-indexed; plainLines is 0-indexed, so subtract one.
	if (plainLine.includes("[× remove]")) {
		const match = /(?:Image|Video) #(\d+)/.exec(plainLine);
		if (match) {
			const n = Number(match[1]);
			const kind = plainLine.includes("Video #") ? "Video" : "Image";
			effects.push({ type: "remove-attachment", n, kind });
			return { state: next, effects };
		}
	}
	// Thinking/tool header click toggles the fold (TUI1 parity: the header
	// line is the fold handle). Match on the plain header text, which is
	// stable across themes ("Thinking…", "Tool" cards). Checked BEFORE the
	// timestamp gate: a header row ending in a timestamp must still fold,
	// not toggle dates.
	if (HEADER_PATTERN.test(plainLine.trimStart()) && /[▸▾]/.test(plainLine)) {
		if (/Thinking|Thought|Inner Voice|Notes/i.test(plainLine)) {
			effects.push({ type: "toggle-thinking" });
		} else {
			effects.push({ type: "toggle-tool" });
		}
		return { state: next, effects };
	}
	// Live TUI3 activity status bar above the composer ("   +✦✦─···· Thinking…  1:19  esc interrupt"):
	// clicking left of "esc interrupt" toggles thinking so it matches user intuition.
	if (
		/[✦+─·]{4,}/.test(plainLine) &&
		/\bThinking…?(?:\s|$)/i.test(plainLine) &&
		/\besc\s+interrupt\b/i.test(plainLine)
	) {
		const escIdx = plainLine.search(/\besc\s+interrupt\b/i);
		if (escIdx < 0 || mouse.col < escIdx + 1) {
			effects.push({ type: "toggle-thinking" });
			return { state: next, effects };
		}
	}
	if (isMessageTimestampClick(mouse, deps.plainLines)) {
		effects.push({ type: "timestamp-cycle" });
		return { state: next, effects };
	}
	const clickedUrl = findUrlInLine(plainLine, mouse.col);
	if (clickedUrl) {
		effects.push({ type: "copy-url", url: clickedUrl });
		return { state: next, effects };
	}
	return { state: next, effects };
}
