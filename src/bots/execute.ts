// One recorded bot run: lock the bot, write its policy, spawn the headless
// agent with the bot's scope, fold every stream-json event into the run
// record (the audit trail) and settle it. Used by `nakata bot run`, the
// scheduler, the inbox poller, and bot-to-bot handoffs.

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { approvalsDir, appendBotLog, botBin, botCommand, botsDir, botPolicy, botRunArgs, botWorkDir, saveLastRun, type Bot, type BotSession } from "./bot.ts";
import { resolveSessionPath } from "../session/jsonl-store.ts";
import { listApprovals } from "./approvals.ts";
import { confineAgent } from "./sandbox.ts";
import { boardContext, markDelivered, postReply, setStatus } from "./board.ts";
import { applyEvent, finalText, listRunIds, loadRun, newRunId, pidAlive, pruneRuns, runsDir, saveRun, type RunEventIndex, type RunRecord, type RunTrigger } from "./runs.ts";

export interface RunOptions {
	trigger: RunTrigger;
	routine?: string;
	from?: string;
	/** Board message this run answers (bot-to-bot), and its hand-off depth. */
	replyTo?: string;
	hops?: number;
	runId?: string;
	plannedAt?: string;
	home?: string;
	timeoutMs?: number;
	/** Called after each persisted change (tests, live printing). */
	onUpdate?: (record: RunRecord) => void;
	/** The agent program (default botCommand()); tests inject a stand-in. */
	command?: string[];
	/** Extra environment for the agent. */
	env?: Record<string, string>;
}

const lockPath = (bot: string, home: string) => join(runsDir(bot, home), ".lock");

/** One run per bot at a time. Returns false while a live run holds the lock. */
export function acquireRunLock(bot: string, runId: string, home = homedir()): boolean {
	mkdirSync(runsDir(bot, home), { recursive: true, mode: 0o700 });
	const path = lockPath(bot, home);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(path, "wx", 0o600);
			writeFileSync(fd, JSON.stringify({ pid: process.pid, runId }));
			closeSync(fd);
			return true;
		} catch {
			try {
				const held = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
				if (pidAlive(held.pid)) return false;
			} catch {
				/* unreadable lock: treat as stale */
			}
			rmSync(path, { force: true }); // the holder died: take over
		}
	}
	return false;
}

export function releaseRunLock(bot: string, home = homedir()): void {
	rmSync(lockPath(bot, home), { force: true });
}

export function runningRunId(bot: string, home = homedir()): string | null {
	try {
		const held = JSON.parse(readFileSync(lockPath(bot, home), "utf8")) as { pid?: number; runId?: string };
		return pidAlive(held.pid) ? (held.runId ?? null) : null;
	} catch {
		return null;
	}
}

interface GitState {
	root: string;
	head: string;
	dirty: Set<string>;
}

const git = (cwd: string, args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 10_000 });

/** The repo's HEAD and dirty paths, or null when the folder is not a git work tree. */
export function gitState(cwd: string): GitState | null {
	const root = git(cwd, ["rev-parse", "--show-toplevel"]);
	if (root.status !== 0) return null;
	const head = git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).stdout?.trim() ?? "";
	const status = git(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
	const dirty = new Set<string>();
	const parts = (status.stdout ?? "").split("\0");
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i]!;
		if (entry.length < 4) continue;
		dirty.add(entry.slice(3));
		if (entry[0] === "R" || entry[0] === "C") i++; // the rename's source path follows
	}
	return { root: root.stdout.trim(), head, dirty };
}

/**
 * Files a run changed that no file tool reported (shell edits, commits):
 * newly dirty paths plus everything committed during the run.
 */
export function gitTouched(before: GitState, after: GitState): string[] {
	const out = new Set<string>();
	for (const path of after.dirty) if (!before.dirty.has(path)) out.add(path);
	if (before.head && after.head && before.head !== after.head) {
		const diff = git(after.root, ["diff", "--name-only", before.head, after.head]);
		for (const path of (diff.stdout ?? "").split("\n")) if (path.trim()) out.add(path.trim());
	}
	return [...out].map((path) => resolve(after.root, path));
}

/** Scheduled occurrences, as opposed to someone talking to the bot. */
export function isRoutineRun(trigger: RunTrigger): boolean {
	return trigger === "schedule" || trigger === "catchup";
}

/**
 * The bot's conversation thread in this folder (routine runs never join it).
 * A folder the bot shares with its owner must never be `--continue`d: that
 * would pick up the owner's latest conversation. A private folder with no
 * recorded run yet still holds the bot's pre-history thread.
 */
export function botSession(
	bot: Bot,
	cwd: string,
	home = homedir(),
	sessionExists = (id: string) => existsSync(resolveSessionPath(cwd, id)),
	runs?: RunRecord[],
): BotSession {
	if (runs) {
		const last = runs.find((r) => r.sessionId && r.cwd === cwd && !isRoutineRun(r.trigger));
		if (last?.sessionId && sessionExists(last.sessionId)) return { resume: last.sessionId };
		return !bot.cwd?.trim() && !runs.some((r) => r.sessionId) ? "continue" : "fresh";
	}
	let anySessionId = false;
	for (const id of listRunIds(bot.name, home, 50)) {
		const r = loadRun(bot.name, id, home);
		if (!r?.sessionId) continue;
		anySessionId = true;
		if (r.cwd === cwd && !isRoutineRun(r.trigger)) {
			return sessionExists(r.sessionId) ? { resume: r.sessionId } : "fresh";
		}
	}
	return !bot.cwd?.trim() && !anySessionId ? "continue" : "fresh";
}

/**
 * Each scheduled occurrence starts fresh: a routine that resumed one growing
 * thread paid for every earlier run (4.2k → 13.7k input tokens over 20 runs
 * in a soak) and the model began answering from history ("Sent.") instead
 * of doing the work. Continuity comes from the last result instead.
 */
export function routinePrompt(task: string, routine: string | undefined, plannedAt: string | undefined): string {
	const due = plannedAt ? new Date(plannedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "";
	return `Scheduled run of your routine "${routine ?? "task"}"${due ? ` (due ${due})` : ""}. Do it now, in full, even if an earlier run did the same.\n\n${task}`;
}

export function routineContext(bot: string, routine: string | undefined, home = homedir(), runs?: RunRecord[]): string {
	if (!routine) return "";
	let prev: RunRecord | undefined;
	if (runs) {
		prev = runs.find((r) => r.routine === routine && r.status === "ok" && r.result);
	} else {
		for (const id of listRunIds(bot, home, 50)) {
			const r = loadRun(bot, id, home);
			if (r && r.routine === routine && r.status === "ok" && r.result) {
				prev = r;
				break;
			}
		}
	}
	return prev ? `The previous run of this routine (${prev.startedAt.slice(0, 16).replace("T", " ")} UTC) answered:\n${prev.result.slice(0, 600)}` : "";
}

export function executeRun(bot: Bot, message: string, opts: RunOptions): Promise<RunRecord> {
	const home = opts.home ?? homedir();
	const cwd = botWorkDir(bot, home);
	const record: RunRecord = {
		id: opts.runId ?? newRunId(),
		bot: bot.name,
		trigger: opts.trigger,
		routine: opts.routine,
		from: opts.from,
		message,
		status: "running",
		startedAt: new Date().toISOString(),
		pid: process.pid,
		cwd,
		model: bot.model,
		tools: [],
		files: [],
		result: "",
		plannedAt: opts.plannedAt,
	};
	const dir = runsDir(bot.name, home);
	if (!acquireRunLock(bot.name, record.id, home)) {
		record.status = "skipped";
		record.error = `${bot.name} is already running (${runningRunId(bot.name, home) ?? "unknown run"})`;
		record.endedAt = record.startedAt;
		saveRun(record, home);
		return Promise.resolve(record);
	}
	const policyPath = join(dir, `${record.id}.policy.json`);
	writeFileSync(policyPath, `${JSON.stringify(botPolicy(bot, record.id, home, opts.trigger), null, 2)}\n`, { mode: 0o600 });
	saveRun(record, home);
	opts.onUpdate?.(record);
	if (opts.replyTo) setStatus(opts.replyTo, "running", record.id, home);
	const routineRun = isRoutineRun(opts.trigger);
	const context = boardContext(bot.name, home);
	const extra = [context, routineRun ? routineContext(bot.name, opts.routine, home) : ""].filter(Boolean).join("\n\n");
	const args = botRunArgs(bot, routineRun ? routinePrompt(message, opts.routine, opts.plannedAt) : message, {
		policyPath,
		cwd,
		context: extra || undefined,
		session: routineRun ? "fresh" : botSession(bot, cwd, home),
	});
	const eventsPath = join(dir, `${record.id}.events.jsonl`);
	const stderrPath = join(dir, `${record.id}.stderr.log`);
	const timeoutMs = opts.timeoutMs ?? Math.max(1, bot.maxMinutes ?? 30) * 60_000;
	const gitBefore = gitState(cwd);

	return new Promise((resolve) => {
		// Its own process group, so a timeout or cancel also stops the shells and
		// tools the agent started (they would otherwise hold its output open).
		const confined = confineAgent(opts.command ?? botCommand(), botsDir(home), cwd);
		if (confined.skipped) appendFileSync(stderrPath, `[bot] approval-file guard off: ${confined.skipped}\n`, { mode: 0o600 });
		const [bin, ...pre] = confined.command;
		const child = spawn(bin!, [...pre, ...args], {
			cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				...confined.env,
				...opts.env,
				NAKATA_BOT_NAME: bot.name,
				NAKATA_BOT_RUN_ID: record.id,
				NAKATA_BOT_HOPS: String(opts.hops ?? 0),
			},
		});
		const pending = new Map<string, { name: string; input: Record<string, unknown> }>();
		const eventIndex: RunEventIndex = { toolsById: new Map(), filesByPath: new Map(), toolsLen: 0, filesLen: 0 };
		const FLUSH_INTERVAL_MS = 250;
		let buffered = "";
		let stderrBytes = 0;
		let dirty = false;
		let timedOut = false;
		let finished = false;
		let lastPersistAt = Date.now();
		let flushTimer: ReturnType<typeof setTimeout> | null = null;
		const persist = () => {
			if (flushTimer) {
				clearTimeout(flushTimer);
				flushTimer = null;
			}
			dirty = false;
			lastPersistAt = Date.now();
			saveRun(record, home);
			opts.onUpdate?.(record);
		};
		const scheduleFlush = (leading: boolean) => {
			dirty = true;
			const wait = Math.max(0, lastPersistAt + FLUSH_INTERVAL_MS - Date.now());
			if (leading && wait === 0) {
				persist();
				return;
			}
			if (flushTimer) return;
			flushTimer = setTimeout(() => {
				flushTimer = null;
				if (dirty && !finished) persist();
			}, wait);
		};
		const onLine = (line: string, final = false) => {
			if (!line.trim()) return;
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			const boundary = applyEvent(record, event, pending, eventIndex);
			if (final) return;
			if (event.type === "result" || event.type === "error") {
				persist();
			} else {
				// Coalesce rapid tool_call/tool_result/text bursts while staying
				// responsive for live Desktop UI updates (leading + 250ms trailing).
				scheduleFlush(boundary);
			}
		};
		const processLines = (lines: string[], final = false) => {
			let batch = "";
			for (const line of lines) {
				if (line.trim()) batch += `${line}\n`;
			}
			if (batch) appendFileSync(eventsPath, batch, { mode: 0o600 });
			for (const line of lines) onLine(line, final);
		};
		// Decode as a stream: a multi-byte character (ş, ğ, emoji) split across
		// two chunks must not turn into replacement marks.
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffered += chunk;
			const lines = buffered.split("\n");
			buffered = lines.pop() ?? "";
			processLines(lines);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			// Diagnostics only; capped so a chatty run cannot fill the disk.
			if (stderrBytes > 256_000) return;
			stderrBytes += chunk.length;
			appendFileSync(stderrPath, chunk, { mode: 0o600 });
		});
		let cancelled = false;
		const stop = () => {
			const group = child.pid ? -child.pid : 0;
			try {
				if (group) process.kill(group, "SIGTERM");
			} catch {}
			setTimeout(() => {
				try {
					if (group) process.kill(group, "SIGKILL");
				} catch {}
			}, 10_000).unref();
		};
		// Waiting for the owner is not work: while one of this run's approvals
		// is pending the clock is held, so a 30 min run can wait its 60 min
		// approval instead of being killed with the owner's answer unread.
		const approvals = approvalsDir(home);
		let timer: ReturnType<typeof setTimeout>;
		const arm = (ms: number) => {
			timer = setTimeout(() => {
				if (listApprovals(approvals, { runId: record.id, status: "pending" }).length) {
					if (dirty) persist();
					return arm(5_000);
				}
				timedOut = true;
				stop();
			}, ms);
		};
		arm(timeoutMs);
		// Stopping `nakata bot run` (desktop Stop, Ctrl-C) stops the agent with it.
		const onSignal = () => {
			cancelled = true;
			stop();
		};
		process.once("SIGTERM", onSignal);
		process.once("SIGINT", onSignal);
		const finish = (code: number | null, spawnError?: string) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			if (flushTimer) {
				clearTimeout(flushTimer);
				flushTimer = null;
			}
			process.off("SIGTERM", onSignal);
			process.off("SIGINT", onSignal);
			if (buffered) processLines([buffered], true);
			buffered = "";
			record.endedAt = new Date().toISOString();
			record.durationMs = Date.parse(record.endedAt) - Date.parse(record.startedAt);
			record.result = finalText(record);
			const gitAfter = gitBefore ? gitState(cwd) : null;
			if (gitBefore && gitAfter) {
				for (const path of gitTouched(gitBefore, gitAfter)) {
					if (!eventIndex.filesByPath.has(path)) {
						const touch = { path, mode: "write" as const, via: "git" as const };
						record.files.push(touch);
						eventIndex.filesByPath.set(path, touch);
						eventIndex.filesLen = record.files.length;
					}
				}
			}
			if (spawnError) {
				record.status = "error";
				record.error = spawnError;
			} else if (cancelled) {
				record.status = "cancelled";
				record.error = "stopped by the owner";
			} else if (timedOut) {
				record.status = "timeout";
				record.error = `stopped after ${Math.round(timeoutMs / 60_000)} min`;
			} else if (record.status === "running") {
				record.status = code === 0 ? "ok" : "error";
				if (code !== 0 && !record.error) {
					let tail = "";
					try {
						tail = readFileSync(stderrPath, "utf8").trim().split("\n").slice(-3).join(" ");
					} catch {}
					record.error = `exited with code ${code}${tail ? `: ${tail.slice(0, 500)}` : ""}`;
				}
			}
			persist();
			releaseRunLock(bot.name, home);
			saveLastRun(bot.name, { at: record.endedAt, ok: record.status === "ok", text: record.result || record.error || "" }, home);
			appendBotLog(bot.name, message, record.result || record.error || "", home);
			if (opts.replyTo) postReply(opts.replyTo, bot.name, record, home);
			if (context) markDelivered(bot.name, home, record.startedAt);
			pruneRuns(bot.name, home);
			resolve(record);
		};
		child.on("error", (error) => finish(null, `could not start ${botBin()}: ${error.message}`));
		child.on("close", (code) => finish(code));
	});
}

/** Compatibility for callers that read the old `--output-format json` text. */
export async function runBotAsync(bot: Bot, message: string, opts: Partial<RunOptions> = {}): Promise<string> {
	const record = await executeRun(bot, message, { trigger: "inbox", ...opts });
	return `${JSON.stringify({ type: "result", result: record.result || record.error || "", is_error: record.status !== "ok" })}\n`;
}
