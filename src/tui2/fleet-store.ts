import type { ZeusProgressEvent } from "../director/zeus.ts";
import type { FleetGroupView, FleetWorkerView } from "./view-state.ts";

export const MAX_FLEET_GROUPS = 16;
export const MAX_WORKERS_PER_GROUP = 128;
export const MAX_ACTIVITY_LOG = 4;
export const MAX_OUTPUT_TAIL = 4000;

export function cardLabel(src: string): string {
	return src === "zeus"
		? "⚡ zeus"
		: src === "mcp-zeus"
			? "⚡ zeus · MCP"
		: src === "nest"
			? "🐣 nest"
			: src === "fleet"
				? "🚀 fleet"
				: src === "agent"
					? "👾 agent"
				: src === "workflow"
					? "🧩 workflow"
					: src;
}

/**
 * Seal a finished batch into transcript text before its live card is dropped:
 * one line per worker with the same ✓/✗/⚡ icon, elapsed, tokens, task and
 * one-line summary the running card showed. The TUI paints ✓ green / ✗ red /
 * header bold via renderFleetSeal (view.ts); here it stays plain text so
 * the store never depends on theme. This is what makes the pretty card survive
 * after a9f61138's drop-on-finish instead of vanishing without a trace.
 */
export function sealFleetGroupText(g: FleetGroupView): string {
	const lines = [`● ${g.label}`];
	for (const w of g.workers) {
		const icon =
			w.phase === "error" ? "✗" : w.phase === "running" || w.phase === "start" ? "⚡" : "✓";
		const parts = [`${icon} ${w.workerType}`];
		if (w.task) parts.push(w.task.length > 44 ? `${w.task.slice(0, 43)}…` : w.task);
		const meta: string[] = [];
		if (w.elapsedMs !== undefined) {
			const sec = Math.max(0, w.elapsedMs) / 1000;
			meta.push(sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m ${Math.floor(sec % 60)}s`);
		}
		const tot = w.tokens ? w.tokens.input + w.tokens.output : 0;
		if (tot > 0) meta.push(`↓ ${tot >= 1000 ? `${(tot / 1000).toFixed(1)}k` : tot} tokens`);
		if (meta.length > 0) parts.push(meta.join(" · "));
		lines.push(`  ${parts.join("  ")}`);
		const summary =
			w.summary && w.phase !== "running" && w.phase !== "start"
				? `${w.summary.length > 72 ? `${w.summary.slice(0, 71)}…` : w.summary}${
						w.confidence !== null && w.confidence !== undefined ? ` (${w.confidence}%)` : ""
					}`
				: "";
		if (summary) lines.push(`      ${summary}`);
	}
	return lines.join("\n");
}

export function allTerminal(g: FleetGroupView): boolean {
	return g.workers.length > 0 && g.workers.every((w) => w.phase === "done" || w.phase === "error");
}

export interface FleetStore {
	groups: FleetGroupView[];
	applyEvent: (ev: ZeusProgressEvent) => void;
	flush: () => boolean;
	hasLiveWorkers: () => boolean;
	/** Source keys of batches that became terminal since the last consume (their
	 *  cards were dropped). Read each pending seal with sealedText(), which
	 *  consumes that source only after the transcript has obtained its text. */
	consumeSealedSources: () => string[];
	/** Return and consume the sealed transcript text for one dropped batch. */
	sealedText: (src: string) => string | null;
}

/**
 * Fleet/zeus/nest/agent progress card store. One card per source per dispatch
 * batch; a new batch starts when a "start" arrives and every worker in the
 * current card is already terminal. Cards whose workers are all terminal are
 * dropped on flush so a frozen "done" summary never lingers on screen.
 */
export function createFleetStore(): FleetStore {
	const bySource = new Map<string, FleetGroupView>();
	const dirty = new Set<string>();
	// Sealed snapshots of dropped batches, keyed by source. A key remains pending
	// until the caller successfully reads that source via sealedText(); then it is
	// deleted. A later batch of the same source overwrites any unread older seal,
	// keeping memory bounded without losing the newest terminal truth.
	const sealed = new Map<string, string>();
	let seq = 0;
	let groups: FleetGroupView[] = [];

	const applyEvent = (ev: ZeusProgressEvent): void => {
		const src = (ev.source ?? "main").slice(0, 64);
		let g = bySource.get(src);
		if (g && ev.phase === "start" && allTerminal(g)) {
			// Progress events are batched. A synchronous done(old) → start(new)
			// burst can arrive before flush() gets its microtask; seal the terminal
			// group here before replacing it so paint timing can never erase history.
			sealed.set(src, sealFleetGroupText(g));
		}
		if (!g || (ev.phase === "start" && allTerminal(g))) {
			if (!g && bySource.size >= MAX_FLEET_GROUPS) {
				const oldest = bySource.keys().next().value;
				if (oldest !== undefined) bySource.delete(oldest);
			}
			g = { id: `fleet-${++seq}`, label: cardLabel(src), source: src, sessionId: ev.sessionId, workers: [] };
			bySource.set(src, g);
		} else if (ev.sessionId) {
			g.sessionId = ev.sessionId;
		}
		dirty.add(src);
		const prev = g.workers.find((w) => w.index === ev.index);
		let activityLog = prev?.activityLog;
		const nextActivity = ev.activity?.slice(0, 2_000);
		if (nextActivity && nextActivity !== prev?.activity) {
			const base = activityLog ?? [];
			activityLog =
				base[base.length - 1] === nextActivity
					? base
					: [...base, nextActivity].slice(-MAX_ACTIVITY_LOG);
		}
		const worker: FleetWorkerView = {
			index: ev.index,
			workerType: ev.workerType.slice(0, 128),
			task: ev.task.slice(0, 4_000),
			phase: ev.phase,
			activity: nextActivity ?? prev?.activity,
			activityLog,
			summary: ev.summary?.slice(0, 8_000) ?? prev?.summary,
			confidence: ev.confidence ?? prev?.confidence,
			startedAt: ev.startedAt ?? prev?.startedAt,
			elapsedMs:
				(ev.phase === "done" || ev.phase === "error") &&
				(ev.startedAt ?? prev?.startedAt)
					? Date.now() - (ev.startedAt ?? prev?.startedAt!)
					: ev.phase === "running" && (ev.startedAt ?? prev?.startedAt)
						? Date.now() - (ev.startedAt ?? prev?.startedAt!)
						: prev?.elapsedMs,
			tokens: ev.tokens ?? prev?.tokens,
			outputTail: ev.textDelta
				? ((prev?.outputTail ?? "") + ev.textDelta).slice(-MAX_OUTPUT_TAIL)
				: prev?.outputTail,
		};
		const idx = g.workers.findIndex((w) => w.index === ev.index);
		if (idx === -1 && g.workers.length < MAX_WORKERS_PER_GROUP) g.workers.push(worker);
		else g.workers[idx] = worker;
		g.workers.sort((a, b) => a.index - b.index);
	};

	/** Drop terminal cards; returns true when the visible set changed. */
	const flush = (): boolean => {
		if (dirty.size === 0) return false;
		let changed = false;
		for (const src of dirty) {
			const g = bySource.get(src);
			if (g && allTerminal(g)) {
				// Seal the finished batch before dropping it: the TUI copies this
				// snapshot into the transcript so the card survives scrollback.
				sealed.set(src, sealFleetGroupText(g));
				bySource.delete(src);
				changed = true;
			} else if (g) {
				changed = true; // running card got an activity update
			}
		}
		// Drop any card that became terminal outside this batch too, so a
		// finished batch never leaves a frozen summary on screen.
		const terminalStillShown = groups.some((g) => allTerminal(g));
		if (changed || terminalStillShown) {
			groups = [...bySource.values()];
		}
		dirty.clear();
		return changed || terminalStillShown;
	};

	const hasLiveWorkers = (): boolean =>
		groups.length > 0 &&
		groups.some((g) => g.workers.some((w) => w.phase === "start" || w.phase === "running"));

	return {
		get groups() {
			return groups;
		},
		applyEvent,
		flush,
		hasLiveWorkers,
		consumeSealedSources: () => [...sealed.keys()],
		sealedText: (src) => {
			const text = sealed.get(src) ?? null;
			sealed.delete(src);
			return text;
		},
	};
}
