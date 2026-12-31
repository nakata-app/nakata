// Instruction Compiler — state persistence + memory provider.
//
// Project-scoped, mirroring src/agent/workstate.ts (~/.svelka/projects/<enc>/).
// The task state is authoritative and versioned (§38); raw user input is kept
// verbatim in an append-only log (§1, §64) so a bad interpretation is always
// recoverable. Storage lives behind AgentMemoryProvider (§34) so a local JSON
// store can later be swapped for SQLite/remote/MCP without touching the reducer
// or compiler.

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { encodeCwd } from "../session/jsonl-store.ts";
import type { TaskState, VerificationState } from "./types.ts";

const TAIL_CHUNK_INITIAL_BYTES = 64 * 1024;
const TAIL_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;
const BACKSLASH_BYTE = 0x5c;

function tryParseMatchingLine(
	buf: Buffer,
	lineStart: number,
	lineEnd: number,
	taskId: string,
	needleBuf: Buffer | null,
): RawUserMessage | null {
	if (lineEnd <= lineStart) return null;
	const lineSlice = buf.subarray(lineStart, lineEnd);
	// Safe fast-reject: if taskId itself requires no JSON escape and the raw line
	// has no backslash escapes (0x5c), any JSON line whose parsed taskId matches
	// MUST contain the verbatim JSON-encoded `"taskId"` bytes.
	if (
		needleBuf !== null &&
		lineSlice.indexOf(BACKSLASH_BYTE) === -1 &&
		lineSlice.indexOf(needleBuf) === -1
	) {
		return null;
	}
	try {
		const m = JSON.parse(buf.toString("utf8", lineStart, lineEnd)) as RawUserMessage | null;
		if (m && typeof m === "object" && m.taskId === taskId) return m;
	} catch {
		/* skip a corrupt line, keep the rest recoverable */
	}
	return null;
}

function buildTaskIdNeedle(taskId: string): Buffer | null {
	const jsonEncoded = JSON.stringify(taskId);
	// If JSON.stringify introduced any backslash escape (quotes, backslash, control chars),
	// fall back to full parsing rather than attempting byte-level rejection.
	if (jsonEncoded.includes("\\")) return null;
	return Buffer.from(jsonEncoded, "utf8");
}

function readTailRawMessages(filePath: string, taskId: string, limit: number): RawUserMessage[] {
	let fd: number;
	try {
		fd = openSync(filePath, "r");
	} catch {
		return [];
	}
	try {
		const fileSize = fstatSync(fd).size;
		if (fileSize <= 0) return [];

		const needleBuf = buildTaskIdNeedle(taskId);
		const reversed: RawUserMessage[] = [];
		let pos = fileSize;
		let chunkSize = TAIL_CHUNK_INITIAL_BYTES;
		let carryBytes: Buffer = Buffer.alloc(0);

		while (pos > 0 && reversed.length < limit) {
			const toRead = Math.min(pos, chunkSize);
			const start = pos - toRead;
			const rawChunk = Buffer.allocUnsafe(toRead);
			let totalRead = 0;
			while (totalRead < toRead) {
				const n = readSync(fd, rawChunk, totalRead, toRead - totalRead, start + totalRead);
				if (n <= 0) break;
				totalRead += n;
			}
			const chunk = totalRead === toRead ? rawChunk : rawChunk.subarray(0, totalRead);
			const buf = carryBytes.length > 0 ? Buffer.concat([chunk, carryBytes]) : chunk;

			let completeStart = 0;
			if (start > 0) {
				const firstNl = buf.indexOf(NEWLINE_BYTE);
				if (firstNl === -1) {
					// Single line exceeds the current chunk window; carry it to the next read.
					carryBytes = buf;
					pos = start;
					chunkSize = Math.min(chunkSize * 2, TAIL_CHUNK_MAX_BYTES);
					continue;
				}
				carryBytes = Buffer.from(buf.subarray(0, firstNl));
				completeStart = firstNl + 1;
			} else {
				carryBytes = Buffer.alloc(0);
			}

			// Walk complete lines from end to start so we only decode/parse up to `limit` matches.
			let lineEnd = buf.length;
			while (lineEnd > completeStart && reversed.length < limit) {
				const nl = buf.lastIndexOf(NEWLINE_BYTE, lineEnd - 1);
				const lineStart = nl >= completeStart ? nl + 1 : completeStart;
				const match = tryParseMatchingLine(buf, lineStart, lineEnd, taskId, needleBuf);
				if (match) reversed.push(match);
				if (nl < completeStart) break;
				lineEnd = nl;
			}

			pos = start;
			chunkSize = Math.min(chunkSize * 2, TAIL_CHUNK_MAX_BYTES);
		}

		// Handle any residual carry if pos hit 0 with carry remaining (e.g. concurrent truncation).
		if (carryBytes.length > 0 && reversed.length < limit) {
			const match = tryParseMatchingLine(carryBytes, 0, carryBytes.length, taskId, needleBuf);
			if (match) reversed.push(match);
		}

		reversed.reverse();
		return reversed;
	} catch {
		return [];
	} finally {
		closeSync(fd);
	}
}

function readAllRawMessages(filePath: string, taskId: string): RawUserMessage[] {
	try {
		const buf = readFileSync(filePath);
		if (buf.length === 0) return [];
		const needleBuf = buildTaskIdNeedle(taskId);
		const out: RawUserMessage[] = [];
		let lineStart = 0;
		while (lineStart < buf.length) {
			const nl = buf.indexOf(NEWLINE_BYTE, lineStart);
			const lineEnd = nl === -1 ? buf.length : nl;
			const match = tryParseMatchingLine(buf, lineStart, lineEnd, taskId, needleBuf);
			if (match) out.push(match);
			if (nl === -1) break;
			lineStart = nl + 1;
		}
		return out;
	} catch {
		return [];
	}
}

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
		const path = rawLogPath(cwd);
		if (limit && limit > 0) {
			return readTailRawMessages(path, taskId, limit);
		}
		return readAllRawMessages(path, taskId);
	},
	};
}

/** Legacy callers only; production passes the actual conversation id. */
export const jsonMemoryProvider = createSessionMemoryProvider();
