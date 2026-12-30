// Display snapshots only. Execution and mutable state ownership stay in the application layer.
import type { TranscriptAttachment, TranscriptRow } from "../interactive-core/turn-state.ts";
import type { InsightsPanelView } from "./insights-panel.ts";
import type { ModelPanelView } from "./models-panel.ts";
import type { SelectionSpan } from "./mouse-selection.ts";
import type { QuestionState } from "./question-state.ts";
import type { TranscriptScrollLayout } from "./scroll-anchor.ts";
import type { HelpPanelData } from "./shared/help-panel.ts";
import type { Theme } from "./shared/theme.ts";
import type { PermissionPrompt } from "./shared/types.ts";
import type { TranscriptCache } from "./transcript-layout.ts";

/**
 * Pure view layer for the core TUI: renders a snapshot into ANSI-coloured
 * terminal lines. No React, no Ink, no reconciler. Every frame re-derives the
 * visible lines from the bounded state, so memory cannot accumulate.
 */

export interface ModelPickerView {
	models: string[];
	current: string;
	query: string;
	selected: number;
	/** Optional live "ping" result for the selected model: empty string while
	 *  idle, set to a short model reply (or an error message) after the user
	 *  presses `t` in the picker. Rendered as a preview panel. */
	test?: string;
	/** The model id `test` was generated FOR. The ping is an async round-trip
	 *  (up to 15s) with no cancellation on cursor movement: without this, a
	 *  slow reply for a PREVIOUSLY selected model could land after the user has
	 *  already arrowed to and tested a different model, silently overwriting
	 *  the second model's (possibly already-displayed) result with the first's
	 *  — the picker has no way to tell them apart since `test` isn't keyed by
	 *  model id. Render/apply guards must compare this against the currently
	 *  selected model before trusting `test`. */
	testFor?: string;
}

export interface ThemePickerView {
	names: string[];
	current: string;
	selected: number;
	query?: string;
}

export interface EffortPickerView {
	levels: string[];
	current: string;
	selected: number;
}

export interface SkillPickerView {
	skills: { name: string; description: string }[];
	selected: number;
}

export interface HelpPanelView {
	data: Pick<HelpPanelData, "intro" | "shortcuts" | "sections">;
	tab: number;
	selected: number;
}

export interface SearchableSessionEntry {
	role: "user" | "assistant";
	/** Whitespace-collapsed display snippet candidate (boilerplate stripped). */
	display: string;
	/** Lowercased, diacritic-folded text for fast substring & multi-word matching. */
	norm: string;
}

export type SessionPickerTab = "local" | "all" | "external";

export interface SessionPickerRow {
	id: string;
	/** Parsed first-user-message preview (never the raw JSON line). */
	label: string;
	/** Optional user-set title from `/rename` (or F2 inside the picker). */
	title?: string;
	/** Raw first user line for full-text search before display truncation. */
	firstUserLine?: string;
	/** Last modification timestamp (ms) used for search cache freshness. */
	mtimeMs?: number;
	/** Owning workspace directory (set for local and cross-workspace rows). */
	cwd?: string;
	/** Short workspace badge shown in the Other workspaces tab. */
	workspaceLabel?: string;
	/** Session origin: local Nakata store or external CLI import source. */
	source?: "local" | "claude" | "codex" | "hermes";
	/** Project-level sequence number, when known. */
	seq?: number;
	/** MM-DD HH:MM stamp of close time, or last-seen fallback. */
	date?: string;
	/** Compact relative age like "3h", "2d". */
	age?: string;
	/** Exact opening timestamp for the detail pane. */
	opened?: string;
	/** Exact close timestamp, or last-seen fallback when close was not graceful. */
	closed?: string;
	/** True when `closed` is a last-activity fallback rather than a graceful close. */
	closeEstimated?: boolean;
	/** Total loaded message count, for the detail pane. */
	messages?: number;
	/** True when the loaded message count is only a recent bounded window. */
	messagesTruncated?: boolean;
	/** Last user/assistant message, loaded lazily for the selected row. */
	lastContent?: string;
	/** Saved session summary, or deterministic last-request/last-reply fallback. */
	recap?: string;
	/** Selected-row preview has been loaded from disk. */
	detailLoaded?: boolean;
	/** Selected-row preview is currently queued for loading. */
	detailLoading?: boolean;
	/** Checkpoint status marker (e.g. "stopped"), when the session has pending work. */
	checkpoint?: string;
	/** Set when another live Nakata process currently holds this session open. */
	activeHolder?: { pid: number; tty?: string };
	/** Work-state snapshot of THIS session (objective/next move), when one was saved. */
	workState?: string[];
	/** Lazily populated chat-turn entries for live sentence/keyword/shortcut search. */
	searchEntries?: SearchableSessionEntry[];
}

/** Concurrent-session fork prompt shown when opening a session already open in another terminal. */
export interface SessionConflictView {
	id: string;
	cwd: string;
	seq?: number;
	label: string;
	holderPid: number;
	holderTty?: string;
	holderStartedAt?: number;
	/** 0 = Fork & continue (recommended), 1 = Attach anyway, 2 = Cancel */
	selected: 0 | 1 | 2;
}

export interface SessionPickerView {
	sessions: SessionPickerRow[];
	selected: number;
	/** Live search query (matches title, chat sentences/keywords, #seq, id, shortcuts). */
	query?: string;
	/** Active picker tab: current dir ("local"), other workspaces ("all"), or external CLIs ("external"). */
	tab?: SessionPickerTab;
	/** Recent sessions from other workspaces (populated for the "Other" tab). */
	allSessions?: SessionPickerRow[];
	/** External sessions discovered from Claude/Codex/Hermes (populated for the "External" tab). */
	externalSessions?: SessionPickerRow[];
	/** Rows per page for ←/→ paging (updated to match visible viewport). */
	pageSize?: number;
	/** Active inline rename prompt (F2 / Ctrl+E), prefilled with current title. */
	renaming?: { id: string; cwd?: string; draft: string } | null;
	/** Active inline delete confirmation (F4 / Ctrl+D): `[Delete? (y/n)]`. */
	confirmDelete?: { id: string; cwd?: string; label: string } | null;
	/** Active inline import confirmation on External tab: `[Import this conversation? (y/n)]`. */
	confirmImport?: { source: "claude" | "codex" | "hermes"; id: string; label: string } | null;
	/** Background transcript indexing progress while scanning chat histories. */
	indexing?: { done: number; total: number };
	/** Transient feedback message (e.g. "Renamed", "Deleted"). */
	statusNote?: string;
	/** Optional project work-state objective/nextMove lines shown above the list. */
	workState?: string[];
	/** Terminal width/height for the two-pane layout (falls back to sane defaults). */
	cols?: number;
	rows?: number;
}

export interface DiffViewerView {
	diff: string;
	scroll: number;
	lastG: boolean;
	mode?: "split" | "unified";
}

/** Wire inbox panel: buffered inbound peer messages (peek, non-draining). */
export interface WireInboxView {
	messages: Array<{ kind: string; from: string; text: string }>;
}

export interface BtwOverlayView {
	question: string;
	status: "loading" | "done" | "error";
	response?: string;
	error?: string;
	scroll: number;
}

/** Full-width overlay showing the last normal model (assistant) response. */
export interface AnswerOverlayView {
	/** Full assistant message text (markdown-rendered in the panel). */
	text: string;
	scroll: number;
}

export interface SessionDetailView {
	id: string;
	count: number;
	userCount: number;
	assistantCount: number;
	toolCount: number;
	title: string | undefined;
	firstContent: string;
	lastContent: string;
	recap: string;
	openedAt?: number;
	closedAt?: number;
	lastSeenAt: number;
	closeEstimated: boolean;
	lastOutputs: string[];
	truncated: boolean;
}

export interface SessionPanelView {
	sessions: {
		id: string;
		seq?: number;
		mtimeMs: number;
		createdAt?: number;
		closedAt?: number;
		firstUserLine: string | undefined;
		title?: string;
		searchEntries?: SearchableSessionEntry[];
	}[];
	index: number;
	filter: string;
	filtering: boolean;
	confirmDelete: string | null;
	detail: SessionDetailView | null;
	detailLoading: string | null;
	/** Background transcript indexing progress while scanning chat histories. */
	indexing?: { done: number; total: number };
}

/**
 * Full-screen swarm inspector state (/swarms). The navigation stack is
 * generic (main → session → worker for any kind); live session data is
 * resolved by the entrypoint each frame and passed alongside. `scroll` is
 * the inspector's OWN offset (the parent transcript offset is preserved and
 * restored on close). `confirmCancel` mirrors sessionPanel.confirmDelete:
 * `d` arms it, Enter confirms, Esc clears it.
 */
export interface SwarmInspectorState {
	stack: import("./swarm-nav.ts").ViewFrame[];
	selected: number;
	scroll: number;
	confirmCancel: string | null;
	sessions: import("../director/session-list.ts").InspectableSession[];
	detail: import("../director/session-list.ts").InspectableDetail | null;
}

export interface FleetWorkerView {
	index: number;
	workerType: string;
	task: string;
	phase: "start" | "running" | "done" | "error";
	activity?: string;
	activityLog?: string[];
	summary?: string;
	confidence?: number | null;
	elapsedMs?: number;
	startedAt?: number;
	tokens?: { input: number; output: number };
	outputTail?: string;
}

export interface FleetGroupView {
	id: string;
	label: string;
	source?: string;
	sessionId?: string;
	workers: FleetWorkerView[];
}

export interface ViewState {
	rows: TranscriptRow[];
	hiddenRows: number;
	/** True once the operator explicitly folded/unfolded the tool family. */
	toolCollapseExplicit?: boolean;
	input: string;
	cursor: number;
	/** Optional composer destination label. Omit for local Nakata. */
	composerTarget?: string;
	busy: boolean;
	busyElapsedMs?: number;
	/** True while Space push-to-talk is recording. */
	pttActive?: boolean;
	pttTranscribing?: boolean;
	voiceInputEnabled?: boolean;
	animationTimeMs?: number;
	isUltra?: boolean;
	/** Timestamp click cycle stage: 0 = clock only (pm), 1 = full date + clock.
	 * Tek tik 0->1, tek tik 1->0 (kisa tarih ara asamasi yok). */
	timestampStage?: number;
	/** Screen row the pointer is over, or null when not hovering. The transcript
	 *  render syntax-highlights the tool-output line on this row. */
	hoveredOutputRow?: number | null;
	themeName?: string;
	modelName: string;
	cwd: string;
	permissionMode?: string;
	contextTokens?: number;
	contextLimit?: number;
	sessionDiff?: { add: number; del: number };
	goal?: { condition: string; elapsed: string; paused: boolean } | null;
	queued?: string[];
	permission?: PermissionPrompt | null;
	permissionIndex?: number;
	question?: QuestionState | null;
	effort?: string;
	modelPicker?: ModelPickerView | null;
	modelPanel?: ModelPanelView | null;
	effortPicker?: EffortPickerView | null;
	skillPicker?: SkillPickerView | null;
	themePicker?: ThemePickerView | null;
	helpPanel?: HelpPanelView | null;
	sessionPicker?: SessionPickerView | null;
	sessionConflict?: SessionConflictView | null;
	menu?: {
		matches: string[];
		selected: number;
		descriptions: Map<string, string>;
		kind: "slash" | "file";
		mentionDir?: string;
	} | null;
	chips?: Array<{ start: number; end: number; label: string }>;
	/** In-input text selection span (shift+arrow); null = none. */
	selection?: { start: number; end: number } | null;
	/** Ctrl+C exit guard armed (TUI1 parity): show "Press Ctrl+C again to exit". */
	exitHint?: boolean;
	/** Transient "✓ copied" hint in the status bar after a mouse-drag copy. */
	copyHint?: string;
	/** Recent sessions for the empty-screen welcome cards (tui1 parity). */
	recentSessions?: WelcomeSessionCard[];
	/** Compact recent-session tabs for the subtle translucent top strip. */
	sessionTabs?: SessionTabItem[];
	/** Session tab id currently hovered by the pointer (or `"__new__"`). */
	hoveredSessionTabId?: string | null;
	/** Display-only attachment metadata; image payload bytes never enter view state. */
	attachments?: TranscriptAttachment[];
	/** Live wire peers (relay-intercom presence band). */
	wireAgents?: Array<{ id: string; hostname: string; client?: string; status: string; live: string; publicKey?: string }>;
	/** Right-side interactive wire session panel. Composer stays active behind it. */
	wireDockOpen?: boolean;
	/** Wire peer id currently under the mouse pointer in the open wire panel. */
	hoveredWirePeerId?: string | null;
	/** True while the mouse pointer hovers over the footer wire button or top peers chip. */
	hoveredWireTrigger?: boolean;
	/** Running detached Bash shells (footer badge, TUI1 parity). */
	bgShells?: number;
	/** Active in-session Schedule timers/crons summary badge (e.g. "1 sched @03:15"). */
	activeScheduleBadge?: string;
	/** Detailed snapshots for all active crons, timers, loops, and tasks (live status strip). */
	activeSchedules?: ActiveScheduleItem[];
	/** Interactive /cron inspector overlay state. */
	cronPanel?: CronPanelView | null;
	/** True on the dim half of the schedule-glyph blink cycle (footer pulse). */
	scheduleGlyphBlink?: boolean;
	/** Durable control-loop items that require explicit human action. */
	needsYou?: number;
	/** Todo progress (footer): completed / total from the session todo list.
	 *  Undefined when the model has not written any todos this session. */
	todoProgress?: { done: number; total: number };
	/** Latest checklist, independent of the scrollable transcript. */
	pinnedPlan?: TranscriptRow;
	/** First stdout line of settings.statusLine, re-run every 10s (footer). */
	customStatus?: string;
	/** Wire push-listener state for the status bar: a glyph tells the user at a
	 *  glance whether this session is reachable by peers (●), offline (○), or
	 *  failed to start (⚠) — the silent-failure case that previously left wire
	 *  dead for months unnoticed. queued is the count of buffered inbound msgs. */
	wireStatus?: { on: boolean; queued: number; error: boolean };
	/** Current tip of the 45s rotating status-bar tip line (footer). */
	rotatingTip?: string;
	/** Wire peer picker overlay (Ctrl+W): pick a live peer to message. */
	wirePicker?: {
		peers: Array<{ id: string; hostname: string; client?: string; live: string }>;
		selected: number;
	} | null;
	/** Live fleet/zeus/nest/agent progress cards (one per source). */
	fleetGroups?: FleetGroupView[];
	/** ←/→-selected worker index within the fleet cards (output-tail focus). */
	fleetFocus?: number | null;
	/** Live tool-execution overlay: running/finished tools of the
	 *  current batch with their streaming output. Auto-shown while tools run,
	 *  Ctrl+B toggles visibility. */
	toolOverlay?: ToolOverlayView;
	/** Full-screen session panel (list + detail + filter + delete). */
	sessionPanel?: SessionPanelView | null;
	/** Full-screen swarm inspector (/swarms): generic session list (Zeus /
	 *  Fleet / Nest / Swarm) with worker drill-down. Viewing never pauses
	 *  execution; data is read live from the session stores each frame. */
	swarmInspector?: SwarmInspectorState | null;
	/** Full-screen insights panel (settings/status/config/usage/stats tabs). */
	insightsPanel?: InsightsPanelView | null;
	/** Full-screen git diff viewer (/diff). */
	diffViewer?: DiffViewerView | null;
	/** Wire inbox panel (/wire inbox): buffered inbound messages. */
	wireInbox?: WireInboxView | null;
	/** Transient, bounded side-question response. */
	btwOverlay?: BtwOverlayView | null;
	/** Last normal model response as a full-width scrollable panel (/answer). */
	answerOverlay?: AnswerOverlayView | null;
	/** Ctrl+R reverse-i-search overlay: query + newest-first matches + cursor. */
	reverseSearch?: { query: string; results: string[]; selected: number } | null;
	/** Manual transcript scroll offset (0 = bottom). PageUp/PageDown or wheel. */
	transcriptScroll?: number;
	/** Assistant messages that arrived while the view was scrolled up (0 = none). */
	unseenMessages?: number;
	/** Mouse drag-selection span (1-indexed screen rows and columns, inclusive).
	 *  Set while a left-drag is in progress so the view can highlight the
	 *  selected rows; cleared on release. */
	selectionSpan?: SelectionSpan | null;
	/** Last turn's completion verdict (single-line), shown as a compact
	 *  right-aligned badge in the status bar. Empty = no verdict. */
	completionVerdict?: string;
	/** Closing line for the last finished turn (label · duration · tokens).
	 *  Rendered in the same status rail the LIVE activity line occupies while
	 *  busy, so ending a turn states what happened instead of silently deleting
	 *  the only status the user had. Cleared when the next turn starts. */
	turnSummary?: TurnSummary | null;
	/** Tip shown on the empty-screen welcome ("Type a message to start"). */
	welcomeTip?: string;
}

export interface Viewport {
	width: number;
	height: number;
	theme: Theme;
	/** Owned by the interactive renderer, never shared globally across sessions. */
	transcriptCache?: TranscriptCache;
	/**
	 * Optional layout probe. renderView calls this once per frame with the
	 * transcript's real maximum scroll offset (rows above the viewport). The
	 * caller uses it to clamp its scroll STATE to the actual content height,
	 * so scrolling up past the top and back down does not waste keypresses/
	 * wheel ticks on a phantom offset. Return an adjusted offset to anchor the
	 * current frame before its visible window is selected.
	 */
	onLayout?: (info: TranscriptScrollLayout) => number | void;
	/** Whether the idle companion needs the shared animation clock. */
	onIdleAnimation?: (visible: boolean) => void;
	/** 1-based screen rows holding transcript text this frame (scroll banner,
	 *  presence band, composer and footer excluded), or null when none are on
	 *  screen. Selection hit-testing, copy and edge auto-scroll use it. */
	onAssistantLine?: (screenRow: number, content: string, rendered?: { lines: string[]; index: number }) => void;
	onTranscriptRows?: (rows: TranscriptScreenRows | null) => void;
	/** 1-based screen hit-map for the open wire session panel or wire picker,
	 *  or null when neither is rendered on screen. */
	onWireHitMap?: (map: WireHitMap | null) => void;
	/** 1-based screen hit-map for the top session tab strip, or null when hidden. */
	onSessionTabsHitMap?: (map: SessionTabsHitMap | null) => void;
	/** 1-based screen hit-map for the full-screen insights/usage panel tabs. */
	onInsightsPanelHitMap?: (map: InsightsPanelHitMap | null) => void;
	/** 1-based screen hit-map for the /resume session picker tabs and visible rows. */
	onSessionPickerHitMap?: (map: SessionPickerHitMap | null) => void;
}

export interface InsightsPanelTabHit {
	/** 1-based inclusive start column on `row`. */
	startCol: number;
	/** 1-based inclusive end column on `row`. */
	endCol: number;
	tab: InsightsPanelView["tab"];
}

export interface InsightsPanelHitMap {
	/** 1-based screen row of the insights/usage panel tab bar. */
	row: number;
	tabs: InsightsPanelTabHit[];
}

export interface SessionPickerTabHit {
	/** 1-based inclusive start column on `tabRow`. */
	startCol: number;
	/** 1-based inclusive end column on `tabRow`. */
	endCol: number;
	tab: SessionPickerTab;
}

export interface SessionPickerRowHit {
	/** 1-based screen row of this clickable session list row. */
	row: number;
	/** 1-based inclusive left column of the list pane. */
	leftCol: number;
	/** 1-based inclusive right column of the list pane. */
	rightCol: number;
	/** Index inside `matchedSessionPickerItems(p)`. */
	index: number;
}

export interface SessionPickerHitMap {
	/** 1-based screen row of the picker header/tab bar (0 if tabs hidden). */
	tabRow: number;
	tabs: SessionPickerTabHit[];
	rows: SessionPickerRowHit[];
}

export interface SessionTabItem {
	id: string;
	seq?: number;
	title: string;
	active?: boolean;
}

export interface SessionTabHit {
	/** 1-based inclusive start column on `row`. */
	startCol: number;
	/** 1-based inclusive end column on `row`. */
	endCol: number;
	/** Target session id, or `"__new__"` for starting a fresh session. */
	id: string;
	active?: boolean;
	/** Click semantics for this hit region (defaults to switch/new based on id). */
	action?: "switch" | "new" | "close";
}

export interface SessionTabsHitMap {
	/** 1-based screen row of the top session tab strip. */
	row: number;
	items: SessionTabHit[];
}

export interface WireHitEntry {
	/** 1-based screen row of this clickable session row. */
	row: number;
	id: string;
	hostname: string;
	/** Target passed to `/wire send <target>` (hostname when set, else full peer id). */
	target: string;
}

export interface WireHitMap {
	/** 1-based left column of the clickable panel (inclusive). */
	leftCol: number;
	/** 1-based right column of the clickable panel (inclusive). */
	rightCol: number;
	/** 1-based screen row of the header/close handle (0 if none). */
	closeRow: number;
	/** Whether this hit-map comes from the right-hand dock or the modal wirePicker overlay. */
	kind: "dock" | "picker";
	/** Clickable peer rows in screen order. */
	rows: WireHitEntry[];
}

export interface TranscriptScreenRows {
	first: number;
	last: number;
}

/**
 * One-line close for a finished turn. The engine reports the verdict and the
 * token totals on its final event; the TUI turns them into a single quiet line
 * so a completed turn is observable without reading the transcript.
 */
export interface TurnSummary {
	/** Status word: "Completed", "Done", "Failed", "Blocked", "Interrupted". */
	label: string;
	/** Wall-clock duration of the whole turn. Undefined = omit. */
	elapsedMs?: number;
	/** Cumulative token usage for the turn. Undefined/zero = omit. */
	tokens?: { input: number; output: number };
	/** Error tone for failed/blocked/interrupted turns. */
	tone?: "ok" | "error";
}

/** A card shown on the empty-screen welcome: a resumable past session. */
export interface WelcomeSessionCard {
	id: string;
	seq?: number;
	title: string;
}

/** Normalized snapshot of an active cron, timer, loop, wakeup, or scheduled task. */
export interface ActiveScheduleItem {
	uid: string;
	id: string;
	source: "session" | "loop" | "wakeup" | "cron" | "oneshot" | "task";
	title: string;
	cadence: string;
	cronExpression?: string;
	nextFireAt: number | null;
	remainingMs: number | null;
	remainingText: string;
	clockText?: string;
	urgent: boolean;
	prompt: string;
	status: string;
	fireCount?: number;
	maxIterations?: number;
	logPath?: string;
	liveInSession: boolean;
}

/** Interactive /cron overlay view snapshot (live items hydrated per frame). */
export interface CronPanelView {
	items: ActiveScheduleItem[];
	selected: number;
	confirmCancel?: string | null;
	statusNote?: string | null;
}

/** Live tool-execution overlay state. One entry per tool call of the
 *  current batch, in start order. Output is the bounded live stream (tail). */
export interface ToolOverlayView {
	entries: Array<{
		id: string;
		name: string;
		preview?: string;
		output: string;
		status: "live" | "complete" | "error";
		/** Wall-clock start for live elapsed-time UX. */
		startedAt?: number;
		/** Last streamed output timestamp; used to surface a genuinely quiet process. */
		lastOutputAt?: number;
	}>;
	/** User toggle: false hides the panel even while tools run. */
	visible: boolean;
}
