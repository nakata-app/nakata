// Generic first-class session registry for delegated work. Every Zeus, Fleet
// and Nest dispatch registers here; generic Swarm runs are listed from their
// SQLite stores via session-list.ts. A session is inspectable while RUNNING
// and after completion. Viewing never controls execution
// (VIEWING != OWNERSHIP): workers keep running while the user browses.
//
// Design: in-memory process registry (same scope as the swarm `active` map).
// Completed sessions are retained bounded (last 20) so status tools can show
// history without injecting full worker history into the parent model context
// (the parent consumes only the synthesized report).

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type SessionKind = "zeus" | "fleet" | "nest" | "swarm" | "redteam" | "workflow";
export type SessionStatus = "running" | "completed" | "failed" | "cancelled";
export type SessionWorkerState = "running" | "done" | "error";

export interface SessionWorker {
	index: number;
	type: string;
	task: string;
	state: SessionWorkerState;
	startedAt: number;
	completedAt?: number;
	summary?: string;
	confidence?: number | null;
	tokens?: { input: number; output: number };
	error?: string;
	transcript?: string;
}

export interface SessionEvent {
	at: number;
	phase: "start" | "activity" | "done" | "error";
	index: number;
	workerType: string;
	summary?: string;
}

export interface SwarmSession {
	id: string;
	kind: SessionKind;
	parentSessionId?: string;
	status: SessionStatus;
	createdAt: number;
	completedAt?: number;
	total: number;
	workers: SessionWorker[];
	events: SessionEvent[];
	errors: string[];
	report?: string;
}

const sessions = new Map<string, SwarmSession>();
const order: string[] = [];
const MAX_RETAINED = 20;
const MAX_EVENTS = 40;
const MAX_WORKER_TRANSCRIPT = 24_000;

let historyFilePath: string | null = null;
let historyLoaded = false;

/**
 * Enable bounded on-disk session history persistence (used by the interactive TUI).
 * Calling with `null` disables disk persistence (default for isolated unit tests).
 */
export function configureAgentHistoryPersistence(filePath: string | null): void {
	historyFilePath = filePath;
	historyLoaded = false;
	if (filePath) hydrateHistoryOnce();
}

function hydrateHistoryOnce(): void {
	if (historyLoaded || !historyFilePath) return;
	historyLoaded = true;
	try {
		const raw = readFileSync(historyFilePath, "utf8");
		const parsed = JSON.parse(raw) as SwarmSession[];
		if (!Array.isArray(parsed)) return;
		for (const item of parsed.slice(-MAX_RETAINED)) {
			if (!item || typeof item.id !== "string" || sessions.has(item.id)) continue;
			const workers: SessionWorker[] = Array.isArray(item.workers)
				? item.workers.map((w) => ({ ...w }))
				: [];
			const restored: SwarmSession = {
				id: item.id,
				kind: item.kind,
				parentSessionId: item.parentSessionId,
				status: item.status === "running" ? "cancelled" : item.status,
				createdAt: item.createdAt,
				completedAt: item.completedAt ?? item.createdAt,
				total: item.total ?? workers.length,
				workers,
				events: Array.isArray(item.events) ? item.events.slice(-MAX_EVENTS) : [],
				errors: Array.isArray(item.errors) ? item.errors.slice(-20) : [],
				...(typeof item.report === "string" ? { report: item.report.slice(0, 4000) } : {}),
			};
			sessions.set(restored.id, restored);
			retain(restored.id);
		}
	} catch {
		/* corrupt/missing history is non-fatal */
	}
}

function persistHistory(): void {
	if (!historyFilePath) return;
	try {
		const completed = order
			.map((id) => sessions.get(id))
			.filter((s): s is SwarmSession => Boolean(s && s.status !== "running"))
			.slice(-MAX_RETAINED)
			.map((s) => ({
				...s,
				report: s.report ? s.report.slice(0, 4000) : undefined,
				workers: s.workers.map((w) => ({
					...w,
					transcript: w.transcript ? w.transcript.slice(-MAX_WORKER_TRANSCRIPT) : undefined,
				})),
			}));
		mkdirSync(dirname(historyFilePath), { recursive: true });
		const tmp = `${historyFilePath}.tmp.${process.pid}`;
		writeFileSync(tmp, JSON.stringify(completed), { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, historyFilePath);
	} catch {
		/* history persistence is best-effort */
	}
}

function pushEvent(s: SwarmSession, e: SessionEvent): void {
	s.events.push(e);
	if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
}

function appendTranscript(w: SessionWorker | undefined, chunk: string): void {
	if (!w || !chunk) return;
	const next = (w.transcript ?? "") + chunk;
	w.transcript = next.length > MAX_WORKER_TRANSCRIPT ? next.slice(-MAX_WORKER_TRANSCRIPT) : next;
}

function retain(id: string): void {
	order.push(id);
	while (order.length > MAX_RETAINED) {
		const oldest = order.shift()!;
		const s = sessions.get(oldest);
		if (s && s.status !== "running") sessions.delete(oldest);
		else if (s) order.push(oldest);
		else continue;
		break;
	}
}

export function createSession(kind: SessionKind, total: number, parentSessionId?: string): SwarmSession {
	hydrateHistoryOnce();
	const session: SwarmSession = {
		id: randomUUID(),
		kind,
		parentSessionId,
		status: "running",
		createdAt: Date.now(),
		total,
		workers: [],
		events: [],
		errors: [],
	};
	sessions.set(session.id, session);
	retain(session.id);
	return session;
}

export function sessionWorkerStart(sessionId: string, index: number, workerType: string, task: string): void {
	const s = sessions.get(sessionId);
	if (!s) return;
	const now = Date.now();
	s.workers[index] = {
		index, type: workerType, task,
		state: "running", startedAt: now, transcript: "",
	};
	pushEvent(s, { at: now, phase: "start", index, workerType });
}

/** Operational worker activity (tool short status, never raw reasoning). Bounded. */
export function sessionWorkerActivity(sessionId: string, index: number, workerType: string, activity: string): void {
	const s = sessions.get(sessionId);
	if (!s || s.status !== "running") return;
	const short = activity.trim().slice(0, 140);
	if (!short) return;
	const last = s.events[s.events.length - 1];
	if (last?.phase === "activity" && last.index === index && last.summary === short) return;
	pushEvent(s, { at: Date.now(), phase: "activity", index, workerType, summary: short });
	const w = s.workers[index];
	if (w) {
		const prefix = (w.transcript ?? "").endsWith("\n") || !(w.transcript ?? "") ? "" : "\n";
		appendTranscript(w, `${prefix}[tool] ${short}\n`);
	}
}

/** Append streamed text/reasoning fragments to a running worker's transcript buffer. */
export function appendWorkerTranscript(sessionId: string, index: number, chunk: string): void {
	const s = sessions.get(sessionId);
	if (!s || !chunk) return;
	appendTranscript(s.workers[index], chunk);
}

export function sessionWorkerDone(
	sessionId: string,
	index: number,
	info: { summary?: string; confidence?: number | null; tokens?: { input: number; output: number } },
): void {
	const s = sessions.get(sessionId);
	if (!s) return;
	const w = s.workers[index];
	const now = Date.now();
	if (w) {
		w.state = "done";
		w.completedAt = now;
		w.summary = info.summary;
		w.confidence = info.confidence;
		w.tokens = info.tokens;
		if (info.summary && !(w.transcript ?? "").trim()) {
			w.transcript = info.summary.slice(0, MAX_WORKER_TRANSCRIPT);
		}
	}
	pushEvent(s, { at: now, phase: "done", index, workerType: w?.type ?? "unknown", summary: info.summary?.slice(0, 140) });
}

export function sessionWorkerError(sessionId: string, index: number, error: string): void {
	const s = sessions.get(sessionId);
	if (!s) return;
	const now = Date.now();
	const w = s.workers[index];
	if (w) {
		w.state = "error";
		w.completedAt = now;
		w.error = error.slice(0, 500);
		appendTranscript(w, `\n[error] ${error.slice(0, 500)}\n`);
	}
	s.errors.push(`worker ${index}: ${error.slice(0, 200)}`);
	pushEvent(s, { at: now, phase: "error", index, workerType: w?.type ?? "unknown", summary: error.slice(0, 140) });
}

/** Terminal transition. Only a running session may transition; returns whether it changed. */
export function completeSession(sessionId: string, status: Exclude<SessionStatus, "running">, report?: string): boolean {
	const s = sessions.get(sessionId);
	if (!s || s.status !== "running") return false;
	s.status = status;
	s.completedAt = Date.now();
	if (report !== undefined) s.report = report;
	persistHistory();
	return true;
}

export function getSession(sessionId: string): SwarmSession | undefined {
	hydrateHistoryOnce();
	return sessions.get(sessionId);
}

export function listSessions(kind?: SessionKind): SwarmSession[] {
	hydrateHistoryOnce();
	const all = [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
	return kind ? all.filter((s) => s.kind === kind) : all;
}

/** Running sessions owned by a parent (for cancellation cleanup on parent abort). */
export function sessionsForParent(parentSessionId: string): SwarmSession[] {
	return [...sessions.values()].filter(
		(s) => s.parentSessionId === parentSessionId && s.status === "running",
	);
}

/** Progress-event shape shared by the Zeus/Fleet/Nest/Workflow dispatchers. */
export interface DispatcherProgressEvent {
	phase: "start" | "running" | "done" | "error";
	index: number;
	total: number;
	workerType: string;
	task?: string;
	summary?: string;
	confidence?: number | null;
	activity?: string;
	textDelta?: string;
	tokens?: { input: number; output: number };
}

/**
 * Maintain a session purely from a dispatcher's progress stream. Lets
 * Fleet/Nest/Workflow register first-class sessions without touching worker internals:
 * start carries index/type/task, done/error carry the outcome, running carries
 * short operational activity and streamed text deltas. Total is learned from
 * the stream (routing may decide the worker count after the session opens).
 */
export function trackSessionFromProgress(sessionId: string, ev: DispatcherProgressEvent): void {
	const s = sessions.get(sessionId);
	if (!s || s.status !== "running") return;
	if (ev.total > s.total) s.total = ev.total;
	if (ev.phase === "start") {
		sessionWorkerStart(sessionId, ev.index, ev.workerType, ev.task ?? "");
	} else if (ev.phase === "running") {
		if (ev.activity) sessionWorkerActivity(sessionId, ev.index, ev.workerType, ev.activity);
		if (ev.textDelta) appendWorkerTranscript(sessionId, ev.index, ev.textDelta);
	} else if (ev.phase === "done") {
		sessionWorkerDone(sessionId, ev.index, {
			summary: ev.summary,
			confidence: ev.confidence,
			tokens: ev.tokens,
		});
	} else if (ev.phase === "error") {
		sessionWorkerError(sessionId, ev.index, ev.summary ?? "worker error");
	}
}

export function clearSessionsForTest(): void {
	sessions.clear();
	order.length = 0;
	historyFilePath = null;
	historyLoaded = false;
}
