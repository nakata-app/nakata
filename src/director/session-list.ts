// Unified inspectable-session list for the fullscreen inspector. Merges the
// in-memory Zeus/Fleet/Nest registry with generic Swarm runs (SQLite) into
// one generic list. No Zeus-only hard-coding: every entry carries its kind,
// and drill-down/cancel route by kind. Read paths never mutate execution.

import { cancelFleetSession } from "./fleet.ts";
import { cancelNestSession } from "./nest.ts";
import { cancelWorkflowSession } from "./runtime.ts";
import { getSession, listSessions, sessionsForParent, type SessionKind, type SwarmSession } from "./swarm-session.ts";
import { cancelSwarm, listSwarmRuns } from "../swarm/runtime.ts";
import type { SwarmIntelligencePlan } from "../swarm/intelligence.ts";
import { cancelZeusSession, cancelZeusSessionsForParent } from "./zeus.ts";

export interface InspectableWorker {
	index: number;
	type: string;
	task: string;
	state: "running" | "done" | "error";
	elapsedMs: number;
	summary: string | null;
	confidence: number | null;
	tokens: { input: number; output: number } | null;
	error: string | null;
	/** Recent operational activity lines (tool status, never raw reasoning). */
	activity: string[];
	/** Live / historical streamed worker output and tool log. */
	transcript?: string;
}

export interface InspectableSession {
	kind: SessionKind;
	id: string;
	label: string;
	status: string;
	total: number;
	done: number;
	elapsedSec: number;
	/** Durable adaptive execution plan when this is a generic Swarm run. */
	intelligence?: SwarmIntelligencePlan;
}

export interface InspectableDetail extends InspectableSession {
	workers: InspectableWorker[];
	errors: string[];
	reportPreview: string | null;
}

export function kindLabel(kind: SessionKind): string {
	return kind === "zeus"
		? "Zeus"
		: kind === "fleet"
			? "Fleet"
			: kind === "nest"
				? "Nest"
				: kind === "workflow"
					? "Workflow"
					: kind === "redteam"
						? "Red Team"
						: "Swarm";
}

function memoryEntry(s: SwarmSession, now: number): InspectableSession {
	return {
		kind: s.kind,
		id: s.id,
		label: kindLabel(s.kind),
		status: s.status,
		total: s.total,
		done: s.workers.filter((w) => w.state !== "running").length,
		elapsedSec: Math.round(((s.completedAt ?? now) - s.createdAt) / 1000),
	};
}

/**
 * All inspectable sessions visible to this conversation: memory sessions
 * (any parent; newest first) plus this conversation's swarm runs. Never
 * throws: an unreadable swarm store is skipped inside listSwarmRuns.
 */
export function listInspectableSessions(cwd: string, ownerSessionId: string, now = Date.now()): InspectableSession[] {
	const out = listSessions().map((s) => memoryEntry(s, now));
	for (const run of listSwarmRuns(cwd, ownerSessionId)) {
		out.push({
			kind: "swarm",
			id: run.runId,
			label: "Swarm",
			status: run.status,
			total: run.counts.total,
			done: run.counts.done + run.counts.failed + run.counts.cancelled,
			elapsedSec: run.elapsedSec,
			...(run.intelligence ? { intelligence: run.intelligence } : {}),
		});
	}
	return out;
}

function workerLabel(kind: SessionKind, type: string, index: number): string {
	return kind === "swarm" ? `task-${index}` : `${type}-${index}`;
}

export function sessionDetail(
	kind: SessionKind,
	id: string,
	cwd: string,
	ownerSessionId: string,
	now = Date.now(),
): InspectableDetail | undefined {
	if (kind === "swarm") {
		const run = listSwarmRuns(cwd, ownerSessionId, { full: true }).find((r) => r.runId === id);
		if (!run) return undefined;
		return {
			kind, id, label: "Swarm", status: run.status,
			total: run.counts.total, done: run.counts.done + run.counts.failed + run.counts.cancelled, elapsedSec: run.elapsedSec,
			...(run.intelligence ? { intelligence: run.intelligence } : {}),
			workers: run.tasks.map((t) => ({
				index: t.id,
				type: "task",
				task: t.title,
				state: t.status === "done" ? "done" as const : t.status === "failed" || t.status === "cancelled" ? "error" as const : "running" as const,
				elapsedMs: 0,
				summary: t.result,
				confidence: null,
				tokens: null,
				error: t.error,
				activity: [],
			})),
			errors: run.tasks.map((t) => t.error).filter((e): e is string => !!e).slice(0, 10),
			reportPreview: null,
		};
	}
	const s = getSession(id);
	if (!s || s.kind !== kind) return undefined;
	const entry = memoryEntry(s, now);
	const activityByWorker = new Map<number, string[]>();
	for (const e of s.events) {
		if (e.phase !== "activity" || !e.summary) continue;
		const list = activityByWorker.get(e.index) ?? [];
		list.push(e.summary);
		activityByWorker.set(e.index, list.slice(-8));
	}
	return {
		...entry,
		workers: s.workers.map((w, i) => ({
			index: w.index ?? i,
			type: w.type,
			task: w.task,
			state: w.state,
			elapsedMs: (w.completedAt ?? now) - w.startedAt,
			summary: w.summary ?? null,
			confidence: w.confidence ?? null,
			tokens: w.tokens ?? null,
			error: w.error ?? null,
			activity: activityByWorker.get(w.index ?? i) ?? [],
			...(w.transcript !== undefined ? { transcript: w.transcript } : {}),
		})),
		errors: [...s.errors],
		reportPreview: s.report ? s.report.slice(0, 2000) : null,
	};
}

export function sessionWorkerLabel(kind: SessionKind, workerType: string, index: number): string {
	return workerLabel(kind, workerType, index);
}

/**
 * Cancel this parent's still-running memory sessions (zeus/fleet/nest/workflow) on
 * parent abort. Generic swarm runs are covered by cancelSessionSwarms.
 * Scoped: only sessions owned by parentSessionId, only while running.
 * Returns the number cancelled. Never throws.
 */
export async function cancelSessionsForParent(parentSessionId: string): Promise<number> {
	let n = 0;
	try {
		n += await cancelZeusSessionsForParent(parentSessionId);
	} catch { /* scoped cleanup never fails the teardown */ }
	const parentSessions = sessionsForParent(parentSessionId);
	if (parentSessions.some((s) => s.kind === "redteam")) {
		try {
			const { cancelRedTeamForParent } = await import("../redteam/campaign-runs.ts");
			n += await cancelRedTeamForParent(parentSessionId);
		} catch { /* scoped cleanup never fails the teardown */ }
	}
	for (const s of parentSessions) {
		try {
			if (s.kind === "fleet" && cancelFleetSession(s.id).cancelled) n++;
			else if (s.kind === "nest" && cancelNestSession(s.id).cancelled) n++;
			else if (s.kind === "workflow" && cancelWorkflowSession(s.id).cancelled) n++;
		} catch { /* continue with siblings */ }
	}
	return n;
}

/**
 * Cancel one inspectable session by kind. Idempotent, scoped to the session:
 * never touches the parent turn or sibling sessions. Swarm needs the
 * conversation scope (cwd + owner) to locate its store.
 */
export async function cancelInspectableSession(
	kind: SessionKind,
	id: string,
	cwd: string,
	ownerSessionId: string,
): Promise<{ cancelled: boolean; reason: string }> {
	if (kind === "zeus") return cancelZeusSession(id);
	if (kind === "fleet") return cancelFleetSession(id);
	if (kind === "nest") return cancelNestSession(id);
	if (kind === "workflow") return cancelWorkflowSession(id);
	if (kind === "redteam") {
		const { cancelRedTeamRun } = await import("../redteam/campaign-runs.ts");
		return cancelRedTeamRun(id);
	}
	try {
		const before = listSwarmRuns(cwd, ownerSessionId).find((r) => r.runId === id);
		if (!before) return { cancelled: false, reason: `unknown swarm run ${id}` };
		if (before.status !== "running" && before.status !== "interrupted") {
			return { cancelled: false, reason: `swarm run ${id} already ${before.status}` };
		}
		await cancelSwarm(cwd, ownerSessionId, id);
		return { cancelled: true, reason: `swarm run ${id} cancelled` };
	} catch (error) {
		return { cancelled: false, reason: String(error) };
	}
}
