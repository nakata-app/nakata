// Instruction Compiler — state persistence + memory provider.
//
// Project-scoped, mirroring src/agent/workstate.ts (~/.svelka/projects/<enc>/).
// The task state is authoritative and versioned (§38); raw user input is kept
// verbatim in an append-only log (§1, §64) so a bad interpretation is always
// recoverable. Storage lives behind AgentMemoryProvider (§34) so a local JSON
// store can later be swapped for SQLite/remote/MCP without touching the reducer
// or compiler.

import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { encodeCwd } from "../session/jsonl-store.ts";
import type { TaskState, VerificationState } from "./types.ts";

/** One verbatim user message (§1). Never mutated; interpretation is stored
 *  separately so the raw wording always outranks any generated summary (§66). */
export interface RawUserMessage {
	messageId: string;
	taskId: string;
	text: string;
	createdAt: string;
}

/** Swappable memory backend (§34). Everything the compiler needs is expressed
 *  here so the JSON implementation below is only ONE possible provider. */
export interface AgentMemoryProvider {
	getActiveTask(cwd: string): TaskState | null;
	saveTaskState(cwd: string, state: TaskState): TaskState;
	appendRawMessage(cwd: string, msg: RawUserMessage): void;
	getRawMessages(cwd: string, taskId: string, limit?: number): RawUserMessage[];
}

let counter = 0;
/** Monotonic-ish unique id. Deterministic prefix + time + counter; no LLM (§35). */
export function newId(prefix: string): string {
	counter = (counter + 1) % 1_000_000;
	return `${prefix}_${Date.now().toString(36)}${counter.toString(36)}`;
}

const EMPTY_VERIFICATION: VerificationState = {
	build: "not_run",
	unitTests: "not_run",
	lint: "not_run",
	manualReproduction: "not_verified",
	userConfirmation: false,
};

/** A brand-new task state for a first user request. */
export function newTaskState(goalPrimary = ""): TaskState {
	const now = new Date().toISOString();
	return {
		taskId: newId("task"),
		version: 1,
		status: "active",
		goalPrimary,
		goalSecondary: [],
		constraints: [],
		preferences: [],
		explicitNonGoals: [],
		protectedBehavior: [],
		acceptanceCriteria: [],
		facts: [],
		assumptions: [],
		uncertainties: [],
		conflicts: [],
		attempts: [],
		failedApproaches: [],
		filesTouched: [],
		verification: { ...EMPTY_VERIFICATION },
		createdAt: now,
		updatedAt: now,
	};
}

/** Active peer identity, when this process is one of several concurrent peers
 *  sharing the same cwd (see AGENTS.md locking/peer-safety). Blank/whitespace-
 *  only is treated as unset so an empty env var never changes the legacy path. */
function currentPeer(): string | undefined {
	const peer = process.env.SVELKA_PEER?.trim();
	return peer || undefined;
}

/**
 * Task state used to be keyed by cwd ALONE, so two peers working the same repo
 * (e.g. a multi-agent A/B/C/D split) silently shared one instruction-task.json:
 * peer B would read peer A's goalPrimary as its own "active task" and the
 * compiled context would steer B's model calls toward A's abandoned work. When
 * SVELKA_PEER is set, state lives under a peer-scoped subdirectory instead;
 * SVELKA_PEER unset (the common single-peer case) keeps the exact legacy path
 * so ordinary usage is unaffected. The peer id reuses encodeCwd's base64url
 * encoding (no `/`, no `..`, no path traversal) rather than being interpolated
 * raw, since it is an arbitrary environment string.
 */
function projectDir(cwd: string, sessionId?: string): string {
	const base = join(homedir(), ".svelka", "projects", encodeCwd(cwd));
	// Explicit conversation identity wins over process/peer identity. Never fall
	// back to shared task state when a conversation has no saved task yet.
	if (sessionId !== undefined) return join(base, "sessions", encodeCwd(sessionId));
	const peer = currentPeer();
	return peer ? join(base, "peers", encodeCwd(peer)) : base;
}

/** Local JSON/JSONL provider. Defensive parse: a corrupt file yields null/empty
 *  rather than throwing, so the compiler degrades to a fresh task (§51). */
export function createSessionMemoryProvider(sessionId?: string): AgentMemoryProvider {
	if (sessionId !== undefined && !sessionId.trim()) throw new Error("sessionId must not be empty");
	const taskStatePath = (cwd: string) => join(projectDir(cwd, sessionId), "instruction-task.json");
	const rawLogPath = (cwd: string) => join(projectDir(cwd, sessionId), "instruction-raw.jsonl");
	return {
	getActiveTask(cwd) {
		try {
			const parsed = JSON.parse(readFileSync(taskStatePath(cwd), "utf8")) as TaskState;
			if (!parsed || typeof parsed.taskId !== "string") return null;
			if (parsed.status === "succeeded" || parsed.status === "abandoned") return null;
			return parsed;
		} catch {
			return null;
		}
	},
	saveTaskState(cwd, state) {
		const dir = projectDir(cwd, sessionId);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		const next: TaskState = { ...state, updatedAt: new Date().toISOString() };
		atomicWriteFile(taskStatePath(cwd), JSON.stringify(next, null, "\t"));
		return next;
	},
	appendRawMessage(cwd, msg) {
		const dir = projectDir(cwd, sessionId);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		appendFileSync(rawLogPath(cwd), `${JSON.stringify(msg)}\n`);
	},
	getRawMessages(cwd, taskId, limit) {
		try {
			const lines = readFileSync(rawLogPath(cwd), "utf8").trim().split("\n");
			const out: RawUserMessage[] = [];
			for (const line of lines) {
				if (!line) continue;
				try {
					const m = JSON.parse(line) as RawUserMessage;
					if (m.taskId === taskId) out.push(m);
				} catch {
					/* skip a corrupt line, keep the rest recoverable */
				}
			}
			return limit && limit > 0 ? out.slice(-limit) : out;
		} catch {
			return [];
		}
	},
	};
}

/** Legacy callers only; production passes the actual conversation id. */
export const jsonMemoryProvider = createSessionMemoryProvider();
