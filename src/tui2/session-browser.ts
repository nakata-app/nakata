import { basename, dirname } from "node:path";
import { loadSessionWorkState, loadWorkState } from "../agent/workstate.ts";
import { preview as sessionPreview } from "../commands/builtin/resume.ts";
import { readCheckpoint } from "../orchestration/checkpoint.ts";
import { clipText, digestMessages } from "../session/closed-digest.ts";
import { listExternalSessions } from "../session/external-import.ts";
import { readActiveSessionLease } from "../session/live-lease.ts";
import { loadSessionMeta } from "../session/meta.ts";
import {
	listRecentProjects,
	listSessions,
	readFirstUserLine,
	readSessionWindow,
	readSessionWindowAsync,
	resolveSessionPath,
} from "../session/store.ts";
import { loadPreviousSummary, loadSavedRecap } from "../session/summary.ts";
import { sessionAge, sessionStamp } from "./session-format.ts";
import {
	activeSessionPickerList,
	activeSessionPickerTab,
	normalizeSessionSearchText,
	selectedSessionPanelItem,
	selectedSessionPickerItem,
} from "./session-panel-model.ts";
import {
	extractSessionSearchEntries,
	hydrateSessionSearchIndex,
} from "./session-search-index.ts";
import type {
	SessionPanelView,
	SessionPickerRow,
	SessionPickerView,
} from "./view-state.ts";

const OTHER_WORKSPACES_LIMIT = 60;
const PREVIEW_BATCH = 12;
const EXTERNAL_SESSIONS_LIMIT = 40;
const SECONDARY_TAB_CACHE_TTL_MS = 15_000;

let otherWorkspacesCache: { cwd: string; at: number; rows: SessionPickerRow[] } | null = null;
let externalSessionsCache: { at: number; rows: SessionPickerRow[] } | null = null;

export function clearSessionBrowserCaches(): void {
	otherWorkspacesCache = null;
	externalSessionsCache = null;
}

export interface SessionBrowserDeps {
	getCwd: () => string;
	requestRender: () => void;
	/** True while `sp` is still the live picker (identity guard for async loads). */
	isCurrentPicker: (sp: SessionPickerView) => boolean;
	/** True while `sp` is still the live panel (identity guard for async loads). */
	isCurrentPanel: (sp: SessionPanelView) => boolean;
}

/** Cheap row: listing every session must not touch four sidecar files per row. */
function toLocalPickerRow(
	cwd: string,
	session: ReturnType<typeof listSessions>[number],
	workspaceLabel?: string,
): SessionPickerRow {
	const displayMs = session.closedAt ?? session.mtimeMs;
	return {
		id: session.id,
		title: undefined,
		label: sessionPreview(session.firstUserLine) || session.id,
		firstUserLine: session.firstUserLine,
		mtimeMs: session.mtimeMs,
		cwd,
		workspaceLabel,
		source: "local",
		seq: session.seq,
		date: sessionStamp(displayMs),
		age: sessionAge(displayMs),
		opened: sessionStamp(session.createdAt ?? session.mtimeMs),
		closed: sessionStamp(displayMs),
		closeEstimated: session.closedAt == null,
	};
}

/** Sidecar reads (checkpoint, meta, lease, work state) for rows already on screen. */
function enrichSessionPickerRow(cwd: string, row: SessionPickerRow): void {
	const cp = readCheckpoint(cwd, row.id);
	const meta = loadSessionMeta(cwd, row.id);
	const holder = readActiveSessionLease(cwd, row.id);
	const sessionWork = loadSessionWorkState(cwd, row.id);
	const rowWorkState: string[] = [];
	if (sessionWork.objective) {
		rowWorkState.push(`Session objective: ${sessionWork.objective}`);
	}
	if (sessionWork.nextMove) {
		rowWorkState.push(`Session next move: ${sessionWork.nextMove}`);
	}
	row.title = meta.title;
	row.label = meta.title || sessionPreview(row.firstUserLine) || row.id;
	row.checkpoint = cp && cp.status !== "completed" ? cp.status : undefined;
	row.activeHolder = holder ? { pid: holder.pid, tty: holder.tty } : undefined;
	row.workState = rowWorkState.length > 0 ? rowWorkState : undefined;
}

function loadOtherWorkspaceRows(currentCwd: string): SessionPickerRow[] {
	const now = Date.now();
	if (
		otherWorkspacesCache &&
		otherWorkspacesCache.cwd === currentCwd &&
		now - otherWorkspacesCache.at < SECONDARY_TAB_CACHE_TTL_MS
	) {
		return otherWorkspacesCache.rows.map((r) => ({ ...r }));
	}
	const rows: SessionPickerRow[] = [];
	try {
		const projects = listRecentProjects(undefined, 20, { excludeCwd: currentCwd })
			.filter((p) => p.cwd && p.cwd !== currentCwd);
		for (const project of projects.slice(0, 18)) {
			const wsLabel = basename(project.cwd) || project.cwd;
			const projectSessions = listSessions(project.cwd, undefined, { limit: 8 });
			for (const s of projectSessions) {
				rows.push(toLocalPickerRow(project.cwd, s, wsLabel));
			}
		}
	} catch {
		// Best-effort cross-workspace discovery.
	}
	rows.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
	const limited = rows.slice(0, OTHER_WORKSPACES_LIMIT);
	otherWorkspacesCache = { cwd: currentCwd, at: now, rows: limited };
	return limited.map((r) => ({ ...r }));
}

function loadExternalPickerRows(): SessionPickerRow[] {
	const now = Date.now();
	if (externalSessionsCache && now - externalSessionsCache.at < SECONDARY_TAB_CACHE_TTL_MS) {
		return externalSessionsCache.rows.map((r) => ({ ...r }));
	}
	const rows: SessionPickerRow[] = [];
	for (const src of ["claude", "codex", "hermes"] as const) {
		try {
			for (const s of listExternalSessions(src).slice(0, 20)) {
				const firstUser = s.messages.find((m) => m.role === "user")?.content ?? "";
				const label = (firstUser || s.id).replace(/\s+/g, " ").trim().slice(0, 80);
				const last = [...s.messages].reverse().find((m) => m.content.trim());
				const parentDir = basename(dirname(s.path)) || src;
				rows.push({
					id: s.id,
					label: label || s.id,
					firstUserLine: firstUser,
					mtimeMs: s.mtimeMs,
					workspaceLabel: parentDir,
					source: src,
					date: sessionStamp(s.mtimeMs),
					age: sessionAge(s.mtimeMs),
					opened: sessionStamp(s.mtimeMs),
					closed: sessionStamp(s.mtimeMs),
					messages: s.messages.length,
					lastContent: last ? last.content.trim().slice(0, 500) : "",
					detailLoaded: true,
					searchEntries: s.messages
						.filter((m) => m.role === "user" || m.role === "assistant")
						.map((m) => {
							const display = m.content.replace(/\s+/g, " ").trim();
							return {
								role: m.role as "user" | "assistant",
								display,
								norm: normalizeSessionSearchText(display),
							};
						})
						.filter((e) => e.display.length > 0 && e.norm.length > 0),
				});
			}
		} catch {
			// Best-effort external discovery.
		}
	}
	rows.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
	const limited = rows.slice(0, EXTERNAL_SESSIONS_LIMIT);
	externalSessionsCache = { at: now, rows: limited };
	return limited.map((r) => ({ ...r }));
}

/** Starts background chat-transcript indexing for the currently active SessionPicker tab. */
export function startSessionPickerTabIndex(picker: SessionPickerView, deps: SessionBrowserDeps): void {
	const tab = activeSessionPickerTab(picker);
	if (tab === "external") {
		picker.indexing = undefined;
		return;
	}
	const list = activeSessionPickerList(picker);
	const progress = hydrateSessionSearchIndex({
		cwd: deps.getCwd(),
		sessions: list,
		isActive: () => deps.isCurrentPicker(picker) && activeSessionPickerTab(picker) === tab,
		onUpdate: (done, total) => {
			if (!deps.isCurrentPicker(picker) || activeSessionPickerTab(picker) !== tab) return;
			picker.indexing = done < total ? { done, total } : undefined;
			if ((picker.query ?? "").trim().length > 0) {
				loadSessionPickerDetail(picker, deps);
			}
			deps.requestRender();
		},
	});
	picker.indexing = progress.done < progress.total ? progress : undefined;
}

/** Builds the resume picker view immediately; secondary tabs hydrate off the open path. */
export function buildSessionPickerView(deps: SessionBrowserDeps): SessionPickerView {
	const cwd = deps.getCwd();
	const sessions = listSessions(cwd, undefined, { includeFirstUserLine: false });
	const ws = loadWorkState(cwd);
	const workState: string[] = [];
	if (ws.objective) workState.push(`Objective: ${ws.objective}`);
	if (ws.nextMove) workState.push(`Next move: ${ws.nextMove}`);
	if (ws.workState.active.length > 0) {
		workState.push(`Active: ${ws.workState.active.join("; ")}`);
	}
	const rows = sessions.map((session) => toLocalPickerRow(cwd, session));
	const now = Date.now();
	const hasFreshOther =
		otherWorkspacesCache !== null &&
		otherWorkspacesCache.cwd === cwd &&
		now - otherWorkspacesCache.at < SECONDARY_TAB_CACHE_TTL_MS;
	const hasFreshExternal =
		externalSessionsCache !== null &&
		now - externalSessionsCache.at < SECONDARY_TAB_CACHE_TTL_MS;

	const picker: SessionPickerView = {
		sessions: rows,
		allSessions: hasFreshOther ? otherWorkspacesCache!.rows.map((r) => ({ ...r })) : [],
		externalSessions: hasFreshExternal ? externalSessionsCache!.rows.map((r) => ({ ...r })) : [],
		tab: "local",
		selected: 0,
		query: "",
		renaming: null,
		confirmDelete: null,
		confirmImport: null,
		workState: workState.length > 0 ? workState : undefined,
		cols: process.stdout.columns ?? 80,
		rows: process.stdout.rows ?? 24,
	};
	startSessionPickerTabIndex(picker, deps);
	hydratePickerPreviews(picker, deps);
	if (!hasFreshOther) {
		setTimeout(() => {
			if (!deps.isCurrentPicker(picker)) return;
			const loaded = loadOtherWorkspaceRows(cwd);
			if (!deps.isCurrentPicker(picker)) return;
			picker.allSessions = loaded;
			if (picker.tab === "all") {
				startSessionPickerTabIndex(picker, deps);
				loadSessionPickerDetail(picker, deps);
			}
			deps.requestRender();
		}, 12);
	}
	if (!hasFreshExternal) {
		setTimeout(() => {
			if (!deps.isCurrentPicker(picker)) return;
			const loaded = loadExternalPickerRows();
			if (!deps.isCurrentPicker(picker)) return;
			picker.externalSessions = loaded;
			if (picker.tab === "external") {
				loadSessionPickerDetail(picker, deps);
			}
			deps.requestRender();
		}, 24);
	}
	return picker;
}


/**
 * Streams first-message previews for every listed session. Listing the whole
 * project history must stay instant, so previews are read in batches with a
 * repaint between them instead of blocking the picker open.
 */
export function hydrateSessionPreviews<
	T extends { id: string; cwd?: string; mtimeMs?: number; firstUserLine?: string },
>(
	cwd: string,
	items: T[],
	isActive: () => boolean,
	onUpdate: () => void,
	enrich?: (item: T) => void,
): void {
	const pending = items.filter((item) => item.firstUserLine === undefined);
	let cursor = 0;
	const runBatch = (): void => {
		if (!isActive()) return;
		const slice = pending.slice(cursor, cursor + PREVIEW_BATCH);
		cursor += slice.length;
		for (const item of slice) {
			item.firstUserLine = readFirstUserLine(
				resolveSessionPath(item.cwd ?? cwd, item.id),
			);
			enrich?.(item);
		}
		if (!isActive()) return;
		if (cursor < pending.length) {
			onUpdate();
			setTimeout(runBatch, 0);
			return;
		}
		onUpdate();
	};
	setTimeout(runBatch, 0);
}

function hydratePickerPreviews(picker: SessionPickerView, deps: SessionBrowserDeps): void {
	hydrateSessionPreviews(
		deps.getCwd(),
		picker.sessions,
		() => deps.isCurrentPicker(picker),
		() => deps.requestRender(),
		(row: SessionPickerRow) => enrichSessionPickerRow(row.cwd ?? deps.getCwd(), row),
	);
}

/** Starts background chat-transcript indexing for an open `/sessions` panel. */
export function startSessionPanelSearchIndex(sp: SessionPanelView, deps: SessionBrowserDeps): void {
	const cwd = deps.getCwd();
	const progress = hydrateSessionSearchIndex({
		cwd,
		sessions: sp.sessions,
		isActive: () => deps.isCurrentPanel(sp),
		onUpdate: (done, total) => {
			if (!deps.isCurrentPanel(sp)) return;
			sp.indexing = done < total ? { done, total } : undefined;
			if (sp.filter.trim().length > 0) {
				loadSessionPanelDetail(sp, deps);
			}
			deps.requestRender();
		},
	});
	if (progress.done < progress.total) {
		sp.indexing = progress;
	}
}

/** Lazily loads the selected resume-picker row's transcript digest. */
export function loadSessionPickerDetail(sp: SessionPickerView, deps: SessionBrowserDeps): void {
	const sel = selectedSessionPickerItem(sp);
	if (!sel || sel.detailLoaded || sel.detailLoading) return;
	if (sel.source && sel.source !== "local") {
		sel.detailLoaded = true;
		return;
	}
	sel.detailLoading = true;
	deps.requestRender();
	void (async () => {
		await Promise.resolve();
		if (!deps.isCurrentPicker(sp)) return;
		const current = selectedSessionPickerItem(sp);
		if (!current || current.id !== sel.id) {
			sel.detailLoading = false;
			return;
		}
		const rowCwd = sel.cwd ?? deps.getCwd();
		const window = await readSessionWindowAsync(sel.id, rowCwd, undefined, 2000);
		if (!deps.isCurrentPicker(sp)) {
			sel.detailLoading = false;
			return;
		}
		const msgs = window.messages;
		if (!sel.searchEntries && !window.truncated) {
			sel.searchEntries = extractSessionSearchEntries(msgs);
		}
		const digest = digestMessages(msgs);
		const lastMessage = [...msgs].reverse().find((m) =>
			(m.type === "user" || m.type === "assistant") &&
			typeof m.content === "string" &&
			m.content.trim(),
		);
		const sessionFile = resolveSessionPath(rowCwd, sel.id);
		const savedSummary = (
			loadSavedRecap(sessionFile) || loadPreviousSummary(sessionFile)
		).trim();
		sel.messages = msgs.length;
		sel.messagesTruncated = window.truncated;
		sel.lastContent =
			lastMessage && typeof lastMessage.content === "string"
				? lastMessage.content.trim().slice(0, 500)
				: "";
		sel.recap = (
			savedSummary ||
			[
				digest.lastUser ? `Last request: ${clipText(digest.lastUser, 220)}` : "",
				digest.lastAssistant ? `Last reply: ${clipText(digest.lastAssistant, 220)}` : "",
			]
				.filter(Boolean)
				.join("\n")
		).slice(0, 2400);
		sel.detailLoaded = true;
		sel.detailLoading = false;
		deps.requestRender();
	})().catch(() => {
		sel.detailLoading = false;
	});
}

/** Lazily loads the selected session-panel row's detail (counts, recap, outputs). */
export function loadSessionPanelDetail(sp: SessionPanelView, deps: SessionBrowserDeps): void {
	const sel = selectedSessionPanelItem(sp);
	if (!sel) {
		sp.detail = null;
		sp.detailLoading = null;
		return;
	}
	if (sp.detail?.id === sel.id) return;
	sp.detailLoading = sel.id;
	deps.requestRender();
	queueMicrotask(() => {
		if (!deps.isCurrentPanel(sp)) return;
		const cwd = deps.getCwd();
		const meta = loadSessionMeta(cwd, sel.id);
		const window = readSessionWindow(sel.id, cwd, undefined, 2000);
		const msgs = window.messages;
		if (!sel.searchEntries && !window.truncated) {
			sel.searchEntries = extractSessionSearchEntries(msgs);
		}
		const userCount = msgs.filter((m) => m.type === "user").length;
		const assistantCount = msgs.filter((m) => m.type === "assistant").length;
		const toolCount = msgs.filter((m) => m.type === "tool_result").length;
		const digest = digestMessages(msgs);
		const firstContent = digest.firstUser ?? "";
		const lastMessage = [...msgs].reverse().find((m) =>
			(m.type === "user" || m.type === "assistant") && typeof m.content === "string" && m.content.trim(),
		);
		const lastContent = lastMessage && typeof lastMessage.content === "string"
			? lastMessage.content.trim()
			: "";
		const sessionFile = resolveSessionPath(cwd, sel.id);
		const savedSummary = (
			loadSavedRecap(sessionFile) || loadPreviousSummary(sessionFile)
		).trim();
		const recap = savedSummary || [
			digest.lastUser ? `Last request: ${clipText(digest.lastUser, 220)}` : "",
			digest.lastAssistant ? `Last reply: ${clipText(digest.lastAssistant, 220)}` : "",
		].filter(Boolean).join("\n");
		const lastOutputs: string[] = [];
		for (let i = msgs.length - 1; i >= 0 && lastOutputs.length < 3; i--) {
			const m = msgs[i];
			if (m.type === "assistant" && m.content.trim()) {
				lastOutputs.unshift(m.content.trim().slice(0, 300));
			}
		}
		sp.detail = {
			id: sel.id,
			count: msgs.length,
			userCount,
			assistantCount,
			toolCount,
			title: meta.title,
			firstContent: firstContent.slice(0, 500),
			lastContent: lastContent.slice(0, 500),
			recap: recap.slice(0, 2400),
			openedAt: sel.createdAt,
			closedAt: sel.closedAt,
			lastSeenAt: sel.mtimeMs,
			closeEstimated: sel.closedAt == null,
			lastOutputs,
			truncated: window.truncated,
		};
		sp.detailLoading = null;
		deps.requestRender();
	});
}
