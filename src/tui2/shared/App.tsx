export { computePickerWindow, movePickerIndex, PICKER_DESCRIPTION_MIN_ROWS, providerDisplayName } from "./picker-layout.ts";
export { formatMessageTimestamp } from "./timestamp-format.ts";

import type { DisplayMessage } from "./types.ts";

// Dot→star spinner for running tool/fleet cards, matching the status line
// (every spinner should grow from a dot into a star). A static glyph
// reads as "hung"; the sparkle spins while the tool runs. Zero deps (no
// ink-spinner). Every theme uses the same braille cadence so a running tool
// reads as visibly animated rather than a near-invisible dot pulse.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const THEME_SPINNER_FRAMES: Record<string, string[]> = {
	cobalt: SPINNER_FRAMES,
	amber: SPINNER_FRAMES,
	amethyst: SPINNER_FRAMES,
	phosphor: SPINNER_FRAMES,
	synthwave: SPINNER_FRAMES,
	abyss: SPINNER_FRAMES,
	ember: SPINNER_FRAMES,
	sakura: SPINNER_FRAMES,
	svelka: SPINNER_FRAMES,
	"cyan-lab": SPINNER_FRAMES,
	sailor: SPINNER_FRAMES,
	slate: SPINNER_FRAMES,
	loom: SPINNER_FRAMES,
	lava: SPINNER_FRAMES,
	graphite: SPINNER_FRAMES,
};

export function spinnerFrames(themeName?: string): string[] {
	return themeName
		? (THEME_SPINNER_FRAMES[themeName] ?? SPINNER_FRAMES)
		: SPINNER_FRAMES;
}

export type MainMouseTrackingMode = boolean | "altScroll";

export function resolveTranscriptWindow(raw: string | undefined): number {
	const value = raw?.trim();
	if (value === undefined || value === "") return 2000;
	const parsed = Number(value);
	if (parsed === 0) return Number.POSITIVE_INFINITY;
	if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
	return 2000;
}

/** Bound TUI state as well as the rendered window; persistence remains on disk. */
export function capDisplayMessages(
	messages: DisplayMessage[],
	transcriptWindow: number,
): DisplayMessage[] {
	if (!Number.isFinite(transcriptWindow)) return messages;
	const limit = Math.max(240, Math.floor(transcriptWindow) * 4);
	return messages.length > limit ? messages.slice(-limit) : messages;
}

// its own light: cobalt a sheen sweeping the rim, amber an inner glow,
// amethyst a facet catching light. graphite keeps the plain dot→star pulse.
const STATUS_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const THEME_STATUS_FRAMES: Record<string, string[]> = {
	cobalt: STATUS_FRAMES, amber: STATUS_FRAMES, amethyst: STATUS_FRAMES,
	phosphor: ["⠏", "⠛", "⠹", "⢸", "⣰", "⣆", "⡇", "⠇"],
	synthwave: STATUS_FRAMES, abyss: STATUS_FRAMES, ember: STATUS_FRAMES, sakura: STATUS_FRAMES,
	"cyan-lab": ["⠁", "⠃", "⠇", "⠃"], sailor: ["⠈", "⠘", "⠸", "⠘"],
	slate: ["⠿", "⣷", "⣾", "⣿", "⣾", "⣷"], loom: ["⠋", "⠙", "⠹", "⠸"], lava: ["⠁", "⠉", "⠋", "⠉"],
};

export function statusFrames(themeName?: string): string[] {
	return themeName
		? (THEME_STATUS_FRAMES[themeName] ?? STATUS_FRAMES)
		: STATUS_FRAMES;
}

// Past this many seconds a still-running turn is "stalled": the spinner shifts to
// the warning hue and the status line says so, so a long/hung turn is visible
// rather than looking the same as a fast one.
export const STALLED_AFTER_S = 60;

export function permissionModeColor(mode?: string): string | null {
	if (mode === "plan") return "rgb(108,150,224)";
	if (mode === "autoMode") return "rgb(120,225,120)";
	if (mode === "acceptEdits") return "rgb(235,75,75)";
	if (mode === "bypassPermissions" || mode === "dontAsk") {
		return "rgb(150,150,150)";
	}
	return null;
}

export const MAX_SESSIONS = 3;

/** Count +/- lines in a toolDiff string (same rules as the on-screen cards). */
export function countToolDiffLines(diff: string): { add: number; del: number } {
	let add = 0;
	let del = 0;
	for (const ln of diff.split("\n")) {
		if (ln.startsWith("+")) add++;
		else if (ln.startsWith("-")) del++;
	}
	return { add, del };
}

/**
 * Permanent session edit tally. Catalog is keyed by tool id and only grows:
 * compaction drops tool cards from `messages` but totals stay. Reset when
 * `messages` is empty (/clear) or when a new "Resumed session …" head line
 * appears (resumeKey changes).
 */
export function foldSessionDiffCatalog(
	catalog: Map<string, { add: number; del: number }>,
	messages: DisplayMessage[],
	resumeKey: string | null,
): {
	catalog: Map<string, { add: number; del: number }>;
	resumeKey: string | null;
	total: { add: number; del: number };
} {
	if (messages.length === 0) {
		return {
			catalog: new Map(),
			resumeKey: null,
			total: { add: 0, del: 0 },
		};
	}
	let nextCatalog = catalog;
	let nextResumeKey = resumeKey;
	const head = messages[0];
	if (head?.kind === "system" && head.text.startsWith("Resumed session")) {
		if (resumeKey !== head.text) {
			nextResumeKey = head.text;
			nextCatalog = new Map();
		}
	}
	// Copy only when we are about to insert (avoid mutating caller's map on no-op).
	let wrote = nextCatalog !== catalog;
	for (const m of messages) {
		if (m.kind !== "tool" || !m.diff || !m.id || nextCatalog.has(m.id))
			continue;
		if (!wrote) {
			nextCatalog = new Map(nextCatalog);
			wrote = true;
		}
		nextCatalog.set(m.id, countToolDiffLines(m.diff));
	}
	let add = 0;
	let del = 0;
	for (const v of nextCatalog.values()) {
		add += v.add;
		del += v.del;
	}
	return {
		catalog: nextCatalog,
		resumeKey: nextResumeKey,
		total: { add, del },
	};
}

const EXPLORATION_TOOLS = new Set(["Read", "LS", "Grep", "Glob"]);
const DELEGATION_TOOLS = new Set(["Agent", "Zeus", "Nest", "SendMessage"]);
const MONITORING_TOOLS = new Set([
	"BashOutput",
	"TaskGet",
	"TaskList",
	"TaskOutput",
	"Monitor",
]);

/** Stable activity labels keep transcripts scannable and testable. */
function exploreVerb(_id: string, names: string[]): string {
	if (names.every((name) => name === "Grep" || name === "Glob")) {
		return "Searched";
	}
	if (names.every((name) => name === "Read")) return "Read";
	return "Explored";
}

export function groupExplorationTools(
	messages: DisplayMessage[],
): DisplayMessage[] {
	const grouped: DisplayMessage[] = [];
	for (let i = 0; i < messages.length;) {
		const first = messages[i];
		const family =
			first?.kind === "tool"
				? EXPLORATION_TOOLS.has(first.name)
					? EXPLORATION_TOOLS
					: DELEGATION_TOOLS.has(first.name)
						? DELEGATION_TOOLS
						: MONITORING_TOOLS.has(first.name)
							? MONITORING_TOOLS
							: undefined
				: undefined;
		if (first?.kind !== "tool" || !family) {
			grouped.push(first);
			i++;
			continue;
		}
		const run: Extract<DisplayMessage, { kind: "tool" }>[] = [];
		while (i < messages.length) {
			const current = messages[i];
			if (current?.kind !== "tool" || !family.has(current.name)) break;
			run.push(current);
			i++;
		}
		if (run.length === 1) {
			grouped.push(run[0]);
			continue;
		}
		grouped.push({
			kind: "toolGroup",
			name:
				family === EXPLORATION_TOOLS
					? exploreVerb(
							run[0].id,
							run.map((m) => m.name),
						)
					: family === DELEGATION_TOOLS
						? "Agents"
						: "Monitored",
			status: run.some((m) => m.status === "running")
				? "running"
				: run.some((m) => m.status === "error")
					? "error"
					: "ok",
			previews: run.map((m) => m.preview),
			count: run.length,
			id: run[0].id,
			// Line counts only: full result bodies would re-walk multi-MB Grep
			// payloads on every status re-render during Zeus fan-outs.
			entries: run.map((m) => ({
				name: m.name,
				preview: m.preview,
				status: m.status,
				resultLineCount:
					m.resultLineCount ?? (m.result ? m.result.split("\n").length : 0),
			})),
		});
	}
	return grouped;
}

export function windowDisplayMessages(
	messages: DisplayMessage[],
	limit: number,
	busy: boolean,
): {
	committedMessages: DisplayMessage[];
	liveMessage: DisplayMessage | null;
	hiddenCount: number;
} {
	const canStillChange = (m: DisplayMessage | undefined): boolean => {
		if (!m) return false;
		if (m.kind === "assistant") return m.live === true;
		if (m.kind === "thinking") return true;
		if (m.kind === "tool" || m.kind === "toolGroup") {
			return m.status === "running";
		}
		if (m.kind === "fleetGroup") {
			return m.workers.some(
				(w) => w.phase === "start" || w.phase === "running",
			);
		}
		return false;
	};
	const finite = Number.isFinite(limit);
	const reserveLiveRow = busy && canStillChange(messages.at(-1));
	const rawLimit = finite
		? Math.max(0, limit) + (reserveLiveRow ? 1 : 0)
		: messages.length;
	const hiddenCount = Math.max(0, messages.length - rawLimit);
	const visibleRaw = hiddenCount > 0 ? messages.slice(-rawLimit) : messages;
	const grouped = groupExplorationTools(visibleRaw);
	const streaming = busy && canStillChange(grouped.at(-1));
	return {
		committedMessages: streaming ? grouped.slice(0, -1) : grouped,
		liveMessage: streaming ? grouped[grouped.length - 1]! : null,
		hiddenCount,
	};
}

/**
 * Re-anchors a collapsed-paste chip's [start,end) span after an edit
 * elsewhere in the input. An edit fully before the span shifts it by the
 * net length delta; an edit fully after it leaves it untouched; an edit
 * that overlaps the span drops the chip (back to plain text) since the
 * collapsed content itself was just touched.
 */
export function shiftPasteChip<T extends { start: number; end: number }>(
	chip: T | null,
	editStart: number,
	editEnd: number,
	insertedLen: number,
): T | null {
	if (!chip) return null;
	if (editEnd <= chip.start) {
		const delta = insertedLen - (editEnd - editStart);
		return { ...chip, start: chip.start + delta, end: chip.end + delta };
	}
	if (editStart >= chip.end) return chip;
	return null;
}

// Same re-anchoring as shiftPasteChip, but over the whole chip list (every
// collapsed paste stays on the line at once, not just the most recent one).
// A chip whose span the edit overlaps is dropped from the array (back to plain
// text); the rest keep their earned index number even after one is dropped.
export function shiftPasteChips<T extends { start: number; end: number }>(
	chips: T[],
	editStart: number,
	editEnd: number,
	insertedLen: number,
): T[] {
	const out: T[] = [];
	for (const chip of chips) {
		const shifted = shiftPasteChip(chip, editStart, editEnd, insertedLen);
		if (shifted) out.push(shifted);
	}
	return out;
}

// Decide whether a paste should collapse to a one-line chip. Only LARGE pastes
// do (4+ lines OR 200+ chars) so short pastes stay inline and editable.
// `index` is the 1-based paste number for this composer session (each paste
// is labeled "#1", "#2", ... so multiple pastes stay distinguishable instead
// of colliding on one generic label). Returns the chip
// span+label, or null to keep the paste inline.
export function decidePasteChip(
	ins: string,
	insStart: number,
	index: number,
): { start: number; end: number; label: string } | null {
	const lineCount = ins.includes("\n") ? ins.split("\n").length : 1;
	if (lineCount < 4 && ins.length < 200) return null;
	const suffix =
		lineCount > 1 ? `+${lineCount - 1} lines` : `+${ins.length} chars`;
	return {
		start: insStart,
		end: insStart + ins.length,
		label: `[Pasted text #${index} ${suffix}]`,
	};
}
