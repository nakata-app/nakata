// The shared board: how bots hand work to each other. A bot posts a task to a
// bot on its `talksTo` list (BotSend); the recipient runs it right away (or on
// the next scheduler tick when busy) and its answer is posted back as a reply.
// Replies and notes are not triggers: the asker reads them as context on its
// next run, so two bots can never ping-pong each other into a loop. Hand-off
// chains are capped at MAX_HOPS.

import {
	appendFileSync,
	type BigIntStats,
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import type { RunRecord } from "./runs.ts";

export type BoardKind = "task" | "reply" | "note";
export type BoardStatus = "queued" | "running" | "done" | "failed";

export interface BoardMessage {
	id: string;
	from: string;
	to: string;
	kind: BoardKind;
	text: string;
	at: string;
	replyTo?: string;
	/** Hand-off depth: a task posted by a run that was itself a hand-off. */
	hops: number;
	status?: BoardStatus;
	runId?: string;
}

type BoardLine =
	| { op: "post"; message: BoardMessage }
	| { op: "status"; id: string; status: BoardStatus; runId?: string; at: string };

export const MAX_HOPS = 3;
const MAX_TEXT = 8_000;
const MAX_CACHE_ENTRIES = 32;
const boardDir = (home = homedir()) => join(nakataStateHome(home), "bots");
const boardPath = (home = homedir()) => join(boardDir(home), "board.jsonl");
const seenPath = (bot: string, home = homedir()) => join(boardDir(home), "board-seen", `${bot}.json`);

interface BoardCacheEntry {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	/** Byte offset immediately after the last newline parsed into `byId`. */
	parsedOffset: number;
	/** Non-empty line count in bytes [0, parsedOffset). */
	parsedLineCount: number;
	/** Total non-empty line count including any trailing non-newline fragment. */
	totalLineCount: number;
	/** Folded messages from complete newline-terminated lines in [0, parsedOffset). */
	byId: Map<string, BoardMessage>;
	/** Queued task IDs within `byId`. */
	queuedIds: Set<string>;
	/** Effective view including any valid trailing non-newline line. */
	effectiveById: Map<string, BoardMessage>;
	effectiveQueuedIds: Set<string>;
	effectiveList: BoardMessage[] | null;
}

const boardCache = new Map<string, BoardCacheEntry>();

function applyBoardLine(
	raw: string,
	byId: Map<string, BoardMessage>,
	queuedIds: Set<string>,
	cloneOnStatus = false,
): boolean {
	if (!raw.trim()) return false;
	try {
		const line = JSON.parse(raw) as BoardLine;
		if (line.op === "post" && line.message?.id) {
			const msg: BoardMessage = { ...line.message };
			byId.set(msg.id, msg);
			if (msg.kind === "task" && msg.status === "queued") queuedIds.add(msg.id);
			else queuedIds.delete(msg.id);
			return true;
		}
		if (line.op === "status") {
			const existing = byId.get(line.id);
			if (existing) {
				const target = cloneOnStatus ? { ...existing } : existing;
				target.status = line.status;
				target.runId = line.runId ?? target.runId;
				if (cloneOnStatus) byId.set(line.id, target);
				if (target.kind === "task" && target.status === "queued") queuedIds.add(line.id);
				else queuedIds.delete(line.id);
				return true;
			}
		}
	} catch {
		/* a torn last line from a crash: skip it */
	}
	return false;
}

function readRange(fd: number, offset: number, length: number): Buffer | null {
	if (length <= 0) return Buffer.alloc(0);
	const buf = Buffer.allocUnsafe(length);
	let filled = 0;
	while (filled < length) {
		const n = readSync(fd, buf, filled, length - filled, offset + filled);
		if (n === 0) return null; // file truncated concurrently
		filled += n;
	}
	return buf;
}

function ingestChunk(entry: BoardCacheEntry, chunk: Buffer): void {
	const lastNl = chunk.lastIndexOf(0x0a);
	if (lastNl >= 0) {
		const completeText = chunk.subarray(0, lastNl + 1).toString("utf8");
		for (const raw of completeText.split("\n")) {
			if (!raw) continue;
			entry.parsedLineCount++;
			applyBoardLine(raw, entry.byId, entry.queuedIds, false);
		}
		entry.parsedOffset += lastNl + 1;
	}
	const tailStart = lastNl >= 0 ? lastNl + 1 : 0;
	const tailText = tailStart < chunk.length ? chunk.subarray(tailStart).toString("utf8") : "";
	if (tailText.length > 0) {
		entry.totalLineCount = entry.parsedLineCount + 1;
		// Parse valid non-newline-terminated last line into an overlay without
		// advancing `parsedOffset`, so torn writes are retried when completed.
		const overlayById = new Map(entry.byId);
		const overlayQueued = new Set(entry.queuedIds);
		if (applyBoardLine(tailText, overlayById, overlayQueued, true)) {
			entry.effectiveById = overlayById;
			entry.effectiveQueuedIds = overlayQueued;
		} else {
			entry.effectiveById = entry.byId;
			entry.effectiveQueuedIds = entry.queuedIds;
		}
	} else {
		entry.totalLineCount = entry.parsedLineCount;
		entry.effectiveById = entry.byId;
		entry.effectiveQueuedIds = entry.queuedIds;
	}
	entry.effectiveList = null;
}

function loadBoardFull(path: string): BoardCacheEntry | null {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		boardCache.delete(path);
		return null;
	}
	try {
		const st = fstatSync(fd, { bigint: true });
		const fileSize = Number(st.size);
		const buf = readRange(fd, 0, fileSize);
		if (buf === null) return null;
		const byId = new Map<string, BoardMessage>();
		const queuedIds = new Set<string>();
		const entry: BoardCacheEntry = {
			dev: st.dev,
			ino: st.ino,
			size: st.size,
			mtimeNs: st.mtimeNs,
			ctimeNs: st.ctimeNs,
			parsedOffset: 0,
			parsedLineCount: 0,
			totalLineCount: 0,
			byId,
			queuedIds,
			effectiveById: byId,
			effectiveQueuedIds: queuedIds,
			effectiveList: null,
		};
		ingestChunk(entry, buf);
		if (!boardCache.has(path) && boardCache.size >= MAX_CACHE_ENTRIES) {
			const oldest = boardCache.keys().next().value;
			if (oldest !== undefined) boardCache.delete(oldest);
		}
		boardCache.set(path, entry);
		return entry;
	} finally {
		closeSync(fd);
	}
}

function loadBoardState(home: string): BoardCacheEntry | null {
	const path = resolve(boardPath(home));
	let st: BigIntStats;
	try {
		st = statSync(path, { bigint: true });
	} catch {
		boardCache.delete(path);
		return null;
	}
	const cached = boardCache.get(path);
	if (
		cached &&
		cached.dev === st.dev &&
		cached.ino === st.ino &&
		cached.size === st.size &&
		cached.mtimeNs === st.mtimeNs &&
		cached.ctimeNs === st.ctimeNs
	) {
		return cached;
	}
	const stSize = Number(st.size);
	if (
		cached &&
		cached.dev === st.dev &&
		cached.ino === st.ino &&
		stSize > Number(cached.size) &&
		cached.parsedOffset <= stSize
	) {
		let fd: number;
		try {
			fd = openSync(path, "r");
		} catch {
			boardCache.delete(path);
			return null;
		}
		try {
			const fst = fstatSync(fd, { bigint: true });
			const fSize = Number(fst.size);
			if (fst.dev === cached.dev && fst.ino === cached.ino && fSize >= cached.parsedOffset) {
				const delta = readRange(fd, cached.parsedOffset, fSize - cached.parsedOffset);
				if (delta !== null) {
					ingestChunk(cached, delta);
					cached.size = fst.size;
					cached.mtimeNs = fst.mtimeNs;
					cached.ctimeNs = fst.ctimeNs;
					return cached;
				}
			}
		} finally {
			closeSync(fd);
		}
	}
	return loadBoardFull(path);
}

function getEffectiveList(entry: BoardCacheEntry): BoardMessage[] {
	if (!entry.effectiveList) {
		entry.effectiveList = [...entry.effectiveById.values()];
	}
	return entry.effectiveList;
}

function append(line: BoardLine, home: string): void {
	mkdirSync(boardDir(home), { recursive: true, mode: 0o700 });
	appendFileSync(boardPath(home), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

export function readBoard(home = homedir()): BoardMessage[] {
	const state = loadBoardState(home);
	if (!state) return [];
	return getEffectiveList(state).map((m) => ({ ...m }));
}

export function postMessage(input: Omit<BoardMessage, "id" | "at" | "status"> & { status?: BoardStatus }, home = homedir()): BoardMessage {
	const message: BoardMessage = {
		...input,
		text: input.text.slice(0, MAX_TEXT),
		id: `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
		at: new Date().toISOString(),
		status: input.kind === "task" ? (input.status ?? "queued") : undefined,
	};
	append({ op: "post", message }, home);
	return message;
}

export function setStatus(id: string, status: BoardStatus, runId: string | undefined, home = homedir()): void {
	append({ op: "status", id, status, runId, at: new Date().toISOString() }, home);
}

/** The answer of a hand-off run goes back to whoever asked. */
export function postReply(taskId: string, bot: string, record: RunRecord, home = homedir()): void {
	const task = loadBoardState(home)?.effectiveById.get(taskId);
	if (!task) return;
	if (record.status === "skipped") return; // still queued: the tick retries it
	setStatus(taskId, record.status === "ok" ? "done" : "failed", record.id, home);
	postMessage({
		from: bot,
		to: task.from,
		kind: "reply",
		text: record.status === "ok" ? record.result || "(no answer)" : `Failed: ${record.error ?? record.status}`,
		replyTo: taskId,
		hops: task.hops,
	}, home);
}

/** Tasks waiting for a bot (queued, or "running" with no live run behind them). */
export function queuedTasks(home = homedir(), olderThanMs = 30_000): BoardMessage[] {
	const state = loadBoardState(home);
	if (!state || state.effectiveQueuedIds.size === 0) return [];
	const cutoff = Date.now() - olderThanMs;
	const out: BoardMessage[] = [];
	for (const id of state.effectiveQueuedIds) {
		const m = state.effectiveById.get(id);
		if (m && m.kind === "task" && m.status === "queued" && Date.parse(m.at) < cutoff) {
			out.push({ ...m });
		}
	}
	return out;
}

function seenAt(bot: string, home: string): string {
	try {
		return (JSON.parse(readFileSync(seenPath(bot, home), "utf8")) as { at: string }).at;
	} catch {
		return "";
	}
}

/** Replies and notes for this bot it has not seen yet, as a prompt block. */
export function boardContext(bot: string, home = homedir(), limit = 10): string {
	const state = loadBoardState(home);
	if (!state) return "";
	const since = seenAt(bot, home);
	const list = getEffectiveList(state);
	const fresh: BoardMessage[] = [];
	if (limit > 0) {
		for (let i = list.length - 1; i >= 0 && fresh.length < limit; i--) {
			const m = list[i]!;
			if (m.kind !== "task" && (m.to === bot || m.to === "all") && m.from !== bot && m.at > since) {
				fresh.push(m);
			}
		}
		fresh.reverse();
	} else {
		for (const m of list) {
			if (m.kind !== "task" && (m.to === bot || m.to === "all") && m.from !== bot && m.at > since) {
				fresh.push(m);
			}
		}
	}
	if (!fresh.length) return "";
	const lines = fresh.map((m) => `- [${m.kind} from ${m.from}${m.replyTo ? ` to your task ${m.replyTo}` : ""}, ${m.at.slice(0, 16).replace("T", " ")}] ${m.text.slice(0, 1500)}`);
	return `Messages on the shared bot board since your last run:\n${lines.join("\n")}`;
}

/** Everything up to now has been shown to this bot. */
export function markDelivered(bot: string, home = homedir(), at = new Date().toISOString()): void {
	mkdirSync(join(boardDir(home), "board-seen"), { recursive: true, mode: 0o700 });
	writeFileSync(seenPath(bot, home), `${JSON.stringify({ at })}\n`, { mode: 0o600 });
}

/** True when `board.jsonl` is over the compaction threshold and has lines to drop or fold. */
export function shouldCompactBoard(home = homedir(), keep = 500): boolean {
	const state = loadBoardState(home);
	if (!state || state.totalLineCount <= keep * 2) return false;
	return state.totalLineCount > state.effectiveById.size || state.effectiveById.size - state.effectiveQueuedIds.size > keep;
}

/**
 * Rewrite the board as its newest `keep` messages (statuses folded in) once
 * it has grown past twice that; queued tasks are always kept.
 */
export function compactBoard(home = homedir(), keep = 500): number {
	const state = loadBoardState(home);
	if (!state || state.totalLineCount <= keep * 2) return 0;
	const all = getEffectiveList(state);
	const kept = all.filter((m, i) => i >= all.length - keep || (m.kind === "task" && m.status === "queued"));
	if (kept.length === all.length && state.totalLineCount === kept.length) return 0;
	const path = boardPath(home);
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, kept.map((message) => `${JSON.stringify({ op: "post", message })}\n`).join(""), { mode: 0o600 });
	renameSync(tmp, path);
	boardCache.delete(resolve(path));
	return all.length - kept.length;
}
