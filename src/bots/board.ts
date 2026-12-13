// The shared board: how bots hand work to each other. A bot posts a task to a
// bot on its `talksTo` list (BotSend); the recipient runs it right away (or on
// the next scheduler tick when busy) and its answer is posted back as a reply.
// Replies and notes are not triggers: the asker reads them as context on its
// next run, so two bots can never ping-pong each other into a loop. Hand-off
// chains are capped at MAX_HOPS.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
const boardDir = (home = homedir()) => join(nakataStateHome(home), "bots");
const boardPath = (home = homedir()) => join(boardDir(home), "board.jsonl");
const seenPath = (bot: string, home = homedir()) => join(boardDir(home), "board-seen", `${bot}.json`);

function append(line: BoardLine, home: string): void {
	mkdirSync(boardDir(home), { recursive: true, mode: 0o700 });
	appendFileSync(boardPath(home), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

export function readBoard(home = homedir()): BoardMessage[] {
	if (!existsSync(boardPath(home))) return [];
	const byId = new Map<string, BoardMessage>();
	for (const raw of readFileSync(boardPath(home), "utf8").split("\n")) {
		if (!raw.trim()) continue;
		try {
			const line = JSON.parse(raw) as BoardLine;
			if (line.op === "post") byId.set(line.message.id, { ...line.message });
			else if (line.op === "status") {
				const m = byId.get(line.id);
				if (m) Object.assign(m, { status: line.status, runId: line.runId ?? m.runId });
			}
		} catch {
			/* a torn last line from a crash: skip it */
		}
	}
	return [...byId.values()];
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
	const task = readBoard(home).find((m) => m.id === taskId);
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
	const cutoff = Date.now() - olderThanMs;
	return readBoard(home).filter((m) => m.kind === "task" && m.status === "queued" && Date.parse(m.at) < cutoff);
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
	const since = seenAt(bot, home);
	const fresh = readBoard(home)
		.filter((m) => m.kind !== "task" && (m.to === bot || m.to === "all") && m.from !== bot && m.at > since)
		.slice(-limit);
	if (!fresh.length) return "";
	const lines = fresh.map((m) => `- [${m.kind} from ${m.from}${m.replyTo ? ` to your task ${m.replyTo}` : ""}, ${m.at.slice(0, 16).replace("T", " ")}] ${m.text.slice(0, 1500)}`);
	return `Messages on the shared bot board since your last run:\n${lines.join("\n")}`;
}

/** Everything up to now has been shown to this bot. */
export function markDelivered(bot: string, home = homedir(), at = new Date().toISOString()): void {
	mkdirSync(join(boardDir(home), "board-seen"), { recursive: true, mode: 0o700 });
	writeFileSync(seenPath(bot, home), `${JSON.stringify({ at })}\n`, { mode: 0o600 });
}

/**
 * Rewrite the board as its newest `keep` messages (statuses folded in) once
 * it has grown past twice that; queued tasks are always kept.
 */
export function compactBoard(home = homedir(), keep = 500): number {
	if (!existsSync(boardPath(home))) return 0;
	const lines = readFileSync(boardPath(home), "utf8").split("\n").filter(Boolean).length;
	if (lines <= keep * 2) return 0;
	const all = readBoard(home);
	const kept = all.filter((m, i) => i >= all.length - keep || (m.kind === "task" && m.status === "queued"));
	const tmp = `${boardPath(home)}.${process.pid}.tmp`;
	writeFileSync(tmp, kept.map((message) => `${JSON.stringify({ op: "post", message })}\n`).join(""), { mode: 0o600 });
	renameSync(tmp, boardPath(home));
	return all.length - kept.length;
}
