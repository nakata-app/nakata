// Run history and audit trail. Every bot run gets a record under
// bots/runs/<bot>/<id>.json (who triggered it, every tool call, the files it
// read or wrote, approvals, result, usage) next to the raw stream-json events
// (<id>.events.jsonl). The record is rewritten as events arrive, so the
// desktop can follow a run live by re-reading it.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { callSummary } from "./approvals.ts";

export type RunTrigger = "manual" | "desktop" | "schedule" | "catchup" | "inbox" | "bot";
export type RunStatus = "running" | "ok" | "error" | "timeout" | "cancelled" | "missed" | "skipped";

export interface ToolCallRecord {
	id: string;
	name: string;
	summary: string;
	ok?: boolean;
	/** First line of the result when the call failed or was denied. */
	error?: string;
	at: string;
	endedAt?: string;
}

export interface FileTouch {
	path: string;
	mode: "read" | "write";
	/** "git": found by comparing the repo before and after (a shell command changed it). */
	via?: "git";
}

export interface RunRecord {
	id: string;
	bot: string;
	trigger: RunTrigger;
	routine?: string;
	/** Sender for inbox / bot-to-bot runs. */
	from?: string;
	message: string;
	status: RunStatus;
	startedAt: string;
	endedAt?: string;
	durationMs?: number;
	pid?: number;
	cwd?: string;
	model?: string;
	sessionId?: string;
	tools: ToolCallRecord[];
	files: FileTouch[];
	result: string;
	error?: string;
	usage?: { input: number; output: number };
	/** Scheduled time a missed / caught-up run belonged to. */
	plannedAt?: string;
}

export const MAX_RUNS_PER_BOT = 200;
const RUN_ID_RE = /^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/;

export const runsDir = (bot: string, home = homedir()) => join(home, ".nakata", "bots", "runs", bot);

export function newRunId(now = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
	return `${stamp}-${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;
}

export function isRunId(id: string): boolean {
	return RUN_ID_RE.test(id);
}

export function saveRun(record: RunRecord, home = homedir()): void {
	const dir = runsDir(record.bot, home);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${record.id}.json`);
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}

export function loadRun(bot: string, id: string, home = homedir()): RunRecord | null {
	if (!isRunId(id)) return null;
	try {
		return JSON.parse(readFileSync(join(runsDir(bot, home), `${id}.json`), "utf8")) as RunRecord;
	} catch {
		return null;
	}
}

/** Newest first run IDs (up to `limit`), without reading the JSON files. */
export function listRunIds(bot: string, home = homedir(), limit = 50): string[] {
	const dir = runsDir(bot, home);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith(".json") && !f.endsWith(".policy.json"))
		.map((f) => f.slice(0, -5))
		.filter(isRunId)
		.sort()
		.reverse()
		.slice(0, limit);
}

/** Newest first. A "running" record whose process is gone is reported as crashed. */
export function listRuns(bot: string, home = homedir(), limit = 50): RunRecord[] {
	return listRunIds(bot, home, limit)
		.map((id) => loadRun(bot, id, home))
		.filter((r): r is RunRecord => r !== null)
		.map(settleStale);
}

export function pidAlive(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function settleStale(r: RunRecord): RunRecord {
	if (r.status !== "running" || pidAlive(r.pid)) return r;
	return { ...r, status: "error", error: r.error ?? "the run's process exited without finishing (crash or reboot)" };
}

/** Keep the newest MAX_RUNS_PER_BOT runs (record + events + policy + stderr). */
export function pruneRuns(bot: string, home = homedir(), keep = MAX_RUNS_PER_BOT): number {
	const dir = runsDir(bot, home);
	if (!existsSync(dir)) return 0;
	const ids = [...new Set(readdirSync(dir).map((f) => f.split(".")[0]!).filter(isRunId))].sort().reverse();
	let removed = 0;
	for (const id of ids.slice(keep)) {
		for (const ext of [".json", ".events.jsonl", ".policy.json", ".stderr.log"]) rmSync(join(dir, `${id}${ext}`), { force: true });
		removed++;
	}
	return removed;
}

/** Raw events after line `from` (0-based), for live tails. */
export function readRunEvents(bot: string, id: string, from = 0, home = homedir()): { lines: unknown[]; next: number } {
	if (!isRunId(id)) return { lines: [], next: from };
	let text = "";
	try {
		text = readFileSync(join(runsDir(bot, home), `${id}.events.jsonl`), "utf8");
	} catch {
		return { lines: [], next: from };
	}
	const all = text.split("\n").filter(Boolean);
	const lines: unknown[] = [];
	for (const line of all.slice(from)) {
		try {
			lines.push(JSON.parse(line));
		} catch {
			/* partial last line: picked up next time */
		}
	}
	return { lines, next: from + lines.length };
}

const READ_TOOLS = new Set(["Read"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function touchFor(name: string, input: Record<string, unknown>): FileTouch | null {
	const path = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : "";
	if (!path) return null;
	if (READ_TOOLS.has(name)) return { path, mode: "read" };
	if (WRITE_TOOLS.has(name)) return { path, mode: "write" };
	return null;
}

export interface RunEventIndex {
	toolsById: Map<string, ToolCallRecord>;
	filesByPath: Map<string, FileTouch>;
	toolsLen: number;
	filesLen: number;
}

const eventIndices = new WeakMap<RunRecord, RunEventIndex>();

function getEventIndex(record: RunRecord, explicit?: RunEventIndex): RunEventIndex {
	let idx = explicit ?? eventIndices.get(record);
	if (!idx) {
		idx = { toolsById: new Map(), filesByPath: new Map(), toolsLen: -1, filesLen: -1 };
		if (!explicit) eventIndices.set(record, idx);
	}
	if (idx.toolsLen !== record.tools.length) {
		idx.toolsById.clear();
		for (const call of record.tools) {
			if (!idx.toolsById.has(call.id)) idx.toolsById.set(call.id, call);
		}
		idx.toolsLen = record.tools.length;
	}
	if (idx.filesLen !== record.files.length) {
		idx.filesByPath.clear();
		for (const file of record.files) {
			if (!idx.filesByPath.has(file.path)) idx.filesByPath.set(file.path, file);
		}
		idx.filesLen = record.files.length;
	}
	return idx;
}

/**
 * Fold one stream-json line into the record (pure apart from `pending`, the
 * per-run map of in-flight call inputs). Returns true when the change is
 * worth persisting right away (a tool boundary or the end).
 */
export function applyEvent(
	record: RunRecord,
	event: Record<string, unknown>,
	pending: Map<string, { name: string; input: Record<string, unknown> }>,
	index?: RunEventIndex,
): boolean {
	const now = new Date().toISOString();
	switch (event.type) {
		case "tool_call": {
			const idx = getEventIndex(record, index);
			const id = String(event.id ?? "");
			const name = String(event.name ?? "");
			const input = (event.input && typeof event.input === "object" ? event.input : {}) as Record<string, unknown>;
			pending.set(id, { name, input });
			const entry: ToolCallRecord = { id, name, summary: callSummary(name, input).slice(name.length + 2), at: now };
			record.tools.push(entry);
			if (!idx.toolsById.has(id)) idx.toolsById.set(id, entry);
			idx.toolsLen = record.tools.length;
			// A tool call starts a new answer: the text before it was narration.
			record.result = "";
			return true;
		}
		case "tool_result": {
			const idx = getEventIndex(record, index);
			const id = String(event.id ?? "");
			let call = idx.toolsById.get(id);
			if (call && call.id !== id) call = record.tools.find((t) => t.id === id);
			const ok = event.is_error !== true;
			if (call) {
				call.ok = ok;
				call.endedAt = now;
				if (!ok) call.error = redactSecrets(String(event.content ?? "")).text.split("\n")[0]!.slice(0, 300);
			}
			const started = pending.get(id);
			pending.delete(id);
			const touch = started && ok ? touchFor(started.name, started.input) : null;
			if (touch) {
				const existing = idx.filesByPath.get(touch.path);
				if (!existing) {
					record.files.push(touch);
					idx.filesByPath.set(touch.path, touch);
					idx.filesLen = record.files.length;
				} else if (touch.mode === "write") {
					existing.mode = "write";
				}
			}
			return true;
		}
		case "text":
			record.result += String(event.content ?? "");
			return false;
		case "error":
			record.error = String(event.content ?? "").slice(0, 1000);
			return true;
		case "result": {
			const usage = event.usage as { input?: number; output?: number; inputTokens?: number; outputTokens?: number } | undefined;
			if (usage) record.usage = { input: usage.input ?? usage.inputTokens ?? 0, output: usage.output ?? usage.outputTokens ?? 0 };
			if (typeof event.session_id === "string") record.sessionId = event.session_id;
			if (event.is_error === true && record.status === "running") record.status = "error";
			return true;
		}
		default:
			return false;
	}
}

/** The bot's final answer, without the harness's trailing DONE marker. */
export function finalText(record: RunRecord): string {
	return record.result.replace(/\s*\bDONE\s*$/, "").trim();
}
