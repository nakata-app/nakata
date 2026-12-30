// Bot scheduler. One LaunchAgent (com.nakata.bots.scheduler) runs `nakata bot
// tick` every minute and at login, whether or not the desktop app is open.
// Each tick starts the routines that came due since the last tick and applies
// the routine's missed-run policy to the ones that came due while the Mac was
// off or asleep: "once" runs a single catch-up now, "skip" records them as
// missed. Every decision lands in the run history, so nothing is silent.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { approvalsDir, botCommand, botsDir, listBots, loadBot, loadLastRun, routinesOf, spawnDetachedRun, type Bot, type Routine } from "./bot.ts";
import { compactBoard, queuedTasks, shouldCompactBoard } from "./board.ts";
import { pruneApprovals } from "./approvals.ts";
import { nextOccurrence, occurrencesBetween, parseCron } from "./cron.ts";
import { runningRunId } from "./execute.ts";
import { newRunId, saveRun, type RunRecord } from "./runs.ts";

export const SCHEDULER_LABEL = "com.nakata.bots.scheduler";
/** A due time this close to the tick is "on time"; older counts as missed. */
export const ON_TIME_GRACE_MS = 3 * 60_000;
/** Bot runs the scheduler starts at once (8 GB machines: keep it small). */
export const MAX_CONCURRENT_RUNS = 2;

interface RoutineState {
	/** Every scheduled time up to here has been handled. */
	through: string;
	lastRunId?: string;
}

type SchedulerState = Record<string, RoutineState>; // key: "<bot>/<routine>"

const statePath = (home: string) => join(botsDir(home), "scheduler.json");
const plistPath = (home: string) => join(home, "Library", "LaunchAgents", `${SCHEDULER_LABEL}.plist`);

function loadState(home: string): SchedulerState {
	try {
		return JSON.parse(readFileSync(statePath(home), "utf8")) as SchedulerState;
	} catch {
		return {};
	}
}

function saveState(state: SchedulerState, home: string): void {
	mkdirSync(botsDir(home), { recursive: true, mode: 0o700 });
	const tmp = `${statePath(home)}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, statePath(home));
}

export type TickAction =
	| { kind: "run"; bot: string; routine: string; task: string; plannedAt: string; trigger: "schedule" | "catchup" }
	| { kind: "missed"; bot: string; routine: string; plannedAt: string; count: number }
	| { kind: "deliver"; bot: string; messageId: string; from: string; text: string; hops: number };

/**
 * Decide what this tick does (pure apart from reading `state`; the caller
 * commits). `busy` says which bots already have a live run.
 */
/** A one-time routine found this long after its moment is not run late. */
export const ONE_TIME_STALE_MS = 24 * 3600_000;

export function planTick(
	bots: Bot[],
	state: SchedulerState,
	now: Date,
	busy: (bot: string) => boolean,
	lastRunAt: (bot: string) => string | undefined = () => undefined,
): { actions: TickAction[]; state: SchedulerState } {
	const next: SchedulerState = { ...state };
	const actions: TickAction[] = [];
	for (const bot of bots) {
		for (const routine of routinesOf(bot)) {
			if (routine.enabled === false) continue;
			const key = `${bot.name}/${routine.id}`;
			// First sight of a routine: start counting from now, never replay history.
			if (!next[key]) {
				next[key] = { through: now.toISOString() };
				if (!routine.at) continue;
				const at = Date.parse(routine.at);
				const ran = lastRunAt(bot.name);
				// Already done (the old per-bot agent ran it), or so long ago that
				// running it now would surprise more than help: record, do not run.
				if (ran && Date.parse(ran) >= at - 60_000) continue;
				if (now.getTime() - at > ONE_TIME_STALE_MS) {
					actions.push({ kind: "missed", bot: bot.name, routine: routine.id, plannedAt: new Date(at).toISOString(), count: 1 });
					continue;
				}
				// Not yet due, or due since the scheduler last looked: count from its moment.
				next[key] = { through: new Date(Math.min(at - 60_000, now.getTime())).toISOString() };
			}
			const due = dueTimes(routine, new Date(next[key]!.through), now);
			if (!due.length) continue;
			// A busy bot keeps its due runs for a later tick (they turn into a
			// catch-up if the run outlasts the grace window).
			if (busy(bot.name)) continue;
			const latest = due[due.length - 1]!;
			const onTime = now.getTime() - latest.getTime() <= ON_TIME_GRACE_MS;
			// The latest due time runs (late ones only under the "once" policy);
			// every other due time is recorded as missed.
			const covered = onTime || (routine.catchup ?? "once") === "once" ? 1 : 0;
			if (covered) {
				actions.push({ kind: "run", bot: bot.name, routine: routine.id, task: routine.task, plannedAt: latest.toISOString(), trigger: onTime ? "schedule" : "catchup" });
			}
			const missed = due.length - covered;
			if (missed > 0) actions.push({ kind: "missed", bot: bot.name, routine: routine.id, plannedAt: due[missed - 1]!.toISOString(), count: missed });
			next[key] = { ...next[key]!, through: now.toISOString() };
		}
	}
	return { actions, state: next };
}

function dueTimes(routine: Routine, after: Date, now: Date): Date[] {
	if (routine.at) {
		const at = new Date(routine.at);
		return at > after && at <= now ? [at] : [];
	}
	return routine.cron ? occurrencesBetween(parseCron(routine.cron), after, now) : [];
}

export interface TickResult {
	started: string[];
	missed: string[];
	delivered: string[];
	deferred: string[];
}

/** One scheduler pass. `start` launches a recorded run (detached in production). */
export function tick(opts: { home?: string; now?: Date; start?: (action: Extract<TickAction, { kind: "run" | "deliver" }>, runId: string) => void } = {}): TickResult {
	const home = opts.home ?? homedir();
	const now = opts.now ?? new Date();
	const bots = listBots(home);
	const busy = (name: string) => runningRunId(name, home) !== null;
	const { actions, state } = planTick(bots, loadState(home), now, busy, (name) => loadLastRun(name, home)?.at);
	const result: TickResult = { started: [], missed: [], delivered: [], deferred: [] };
	let running = bots.filter((b) => busy(b.name)).length;
	const start = opts.start ?? createTickStarter();
	const startedBots = new Set<string>();
	// Oldest owed run first, so a busy every-minute routine cannot starve the
	// other routines of the same bot.
	const ordered = [
		...actions.filter((a) => a.kind !== "run"),
		...actions.filter((a) => a.kind === "run").sort((a, b) => a.plannedAt.localeCompare(b.plannedAt)),
	];
	for (const action of ordered) {
		if (action.kind === "missed") {
			const record: RunRecord = {
				id: newRunId(now),
				bot: action.bot,
				trigger: "schedule",
				routine: action.routine,
				message: "",
				status: "missed",
				startedAt: now.toISOString(),
				endedAt: now.toISOString(),
				plannedAt: action.plannedAt,
				tools: [],
				files: [],
				result: "",
				// Asleep, or still busy (slots full, the bot's own run running) past the
				// grace window: the tick cannot tell which, so it does not guess.
				error: `${action.count} scheduled run${action.count === 1 ? "" : "s"} missed (the Mac was asleep, or runs were still busy at that time)`,
			};
			saveRun(record, home);
			result.missed.push(`${action.bot}/${action.routine}`);
			continue;
		}
		if (action.kind === "run") {
			// Over the cap, or this bot already got a run this tick (one run per
			// bot at a time): leave it due, a later tick catches it up.
			if (running >= MAX_CONCURRENT_RUNS || startedBots.has(action.bot)) {
				const key = `${action.bot}/${action.routine}`;
				state[key] = { ...state[key]!, through: new Date(Date.parse(action.plannedAt) - 1).toISOString() };
				result.deferred.push(key);
				continue;
			}
			const runId = newRunId(now);
			start(action, runId);
			state[`${action.bot}/${action.routine}`]!.lastRunId = runId;
			running++;
			startedBots.add(action.bot);
			result.started.push(`${action.bot}/${action.routine}`);
		}
	}
	// Hand-offs that could not start when they were posted (recipient busy).
	for (const task of queuedTasks(home)) {
		if (running >= MAX_CONCURRENT_RUNS) break;
		if (busy(task.to) || startedBots.has(task.to) || !loadBot(task.to, home)) continue;
		start({ kind: "deliver", bot: task.to, messageId: task.id, from: task.from, text: task.text, hops: task.hops }, newRunId(now));
		running++;
		startedBots.add(task.to);
		result.delivered.push(task.id);
	}
	saveState(state, home);
	// Once an hour: prune old approvals and compact the board. Also compact
	// off-hour if the board grew past its threshold (e.g. when :00 was missed).
	if (now.getMinutes() === 0) {
		pruneApprovals(approvalsDir(home), 30, now.getTime());
		compactBoard(home);
	} else if (shouldCompactBoard(home)) {
		compactBoard(home);
	}
	return result;
}

/**
 * Per-tick launcher that resolves `schedulerEnv()` lazily at most once per
 * tick so concurrent due runs share a single shell environment lookup.
 */
export function createTickStarter(
	spawn: typeof spawnDetachedRun = spawnDetachedRun,
	loadEnv: () => NodeJS.ProcessEnv = schedulerEnv,
): (action: Extract<TickAction, { kind: "run" | "deliver" }>, runId: string) => void {
	let cachedEnv: NodeJS.ProcessEnv | undefined;
	const env = () => (cachedEnv ??= loadEnv());
	return (action, runId) => {
		if (action.kind === "deliver") {
			spawn(action.bot, ["--run-id", runId, "--trigger", "bot", "--from", action.from, "--reply-to", action.messageId, "--hops", String(action.hops), "--", action.text], env());
			return;
		}
		spawn(action.bot, ["--run-id", runId, "--trigger", action.trigger, "--routine", action.routine, "--planned-at", action.plannedAt, "--", action.task], env());
	};
}

// launchd starts jobs with a bare environment; runs need the owner's provider
// keys, which live in ~/.zshrc. Load it lazily once per tick that launches runs.
function schedulerEnv(): NodeJS.ProcessEnv {
	if (process.env.NAKATA_BOT_SHELL_ENV === "0") return process.env;
	const out = spawnSync("/bin/zsh", ["-c", "source ~/.zshrc >/dev/null 2>&1; env -0"], { encoding: "utf8", timeout: 10_000 });
	if (out.status !== 0 || !out.stdout) return process.env;
	const env: NodeJS.ProcessEnv = {};
	for (const pair of out.stdout.split("\0")) {
		const eq = pair.indexOf("=");
		if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
	}
	return { ...env, ...pick(process.env, ["NAKATA_BIN", "HOME"]) };
}

function pick(env: NodeJS.ProcessEnv, keys: string[]): NodeJS.ProcessEnv {
	return Object.fromEntries(keys.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
}

const xml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function schedulerPlist(command: string[], home: string): string {
	// StartInterval + RunAtLoad instead of StartCalendarInterval: launchd fires
	// at login and every minute, and the tick itself decides what is due or
	// missed, so routines can use any cron and a sleeping Mac catches up.
	// AbandonProcessGroup keeps the runs a tick starts alive after it exits.
	// No NAKATA_BIN: the tick runs bots with its own program (botCommand).
	const env: Record<string, string> = {
		NAKATA_BOT: "1",
		HOME: home,
		PATH: `${join(home, ".local", "bin")}:${join(home, "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
	};
	const envXml = Object.entries(env).map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>`).join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${SCHEDULER_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${command.map((part) => `\t\t<string>${xml(part)}</string>`).join("\n")}
		<string>bot</string>
		<string>tick</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
${envXml}
	</dict>
	<key>StartInterval</key>
	<integer>60</integer>
	<key>RunAtLoad</key>
	<true/>
	<key>AbandonProcessGroup</key>
	<true/>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardOutPath</key>
	<string>${xml(join(botsDir(home), "scheduler.log"))}</string>
	<key>StandardErrorPath</key>
	<string>${xml(join(botsDir(home), "scheduler.err"))}</string>
</dict>
</plist>
`;
}

export function schedulerStatus(home = homedir()): { installed: boolean; loaded: boolean; lastTick?: string } {
	const installed = existsSync(plistPath(home));
	const listed = platform() === "darwin" ? spawnSync("launchctl", ["list", SCHEDULER_LABEL], { encoding: "utf8", timeout: 5_000 }) : null;
	let lastTick: string | undefined;
	try {
		lastTick = (JSON.parse(readFileSync(join(botsDir(home), "scheduler.tick"), "utf8")) as { at: string }).at;
	} catch {}
	return { installed, loaded: listed?.status === 0, lastTick };
}

export function markTick(home = homedir()): void {
	mkdirSync(botsDir(home), { recursive: true, mode: 0o700 });
	writeFileSync(join(botsDir(home), "scheduler.tick"), `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid })}\n`, { mode: 0o600 });
}

/**
 * The program the agent will run every minute. From a source checkout (a
 * possibly short-lived worktree) the installed `nakata` is preferred, and a
 * compiled nakata reached through that PATH alias (~/bin/nakata → the live
 * release) is installed by the alias: later deploys prune the release
 * folder, the alias follows them. Any candidate must answer `bot scheduler
 * status`, so an older CLI that has no scheduler is never installed.
 */
export function schedulerCommand(
	self: string[] = botCommand(),
	installed: string | null = Bun.which("nakata"),
	works: (command: string[]) => boolean = (command) =>
		spawnSync(command[0]!, [...command.slice(1), "bot", "scheduler", "status"], { encoding: "utf8", timeout: 15_000 }).stdout?.trim().startsWith("{") ?? false,
): string[] | null {
	const fromSource = self.length > 1 && !process.env.NAKATA_BIN;
	const alias = !fromSource && installed && self.length === 1 && sameFile(installed, self[0]!);
	const candidates = (fromSource || alias) && installed ? [[installed], self] : [self];
	return candidates.find(works) ?? null;
}

function sameFile(a: string, b: string): boolean {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

/** Install (or refresh) the scheduler agent. Returns a problem, or null. */
export function installScheduler(home = homedir()): string | null {
	if (platform() !== "darwin") return "scheduling is supported on macOS only";
	const picked = schedulerCommand();
	if (!picked) return "no nakata that knows `bot tick` was found; update nakata first";
	const [first, ...rest] = picked;
	const command = [Bun.which(first!) ?? first!, ...rest];
	mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true, mode: 0o700 });
	mkdirSync(botsDir(home), { recursive: true, mode: 0o700 });
	const text = schedulerPlist(command, home);
	const path = plistPath(home);
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	if (current === text && schedulerStatus(home).loaded) return null;
	writeFileSync(path, text, { mode: 0o600 });
	spawnSync("launchctl", ["unload", path], { timeout: 5_000 });
	const loaded = spawnSync("launchctl", ["load", path], { encoding: "utf8", timeout: 5_000 });
	return loaded.status === 0 ? null : `launchctl load failed: ${loaded.stderr?.slice(0, 500)}`;
}

export function uninstallScheduler(home = homedir()): void {
	const path = plistPath(home);
	if (!existsSync(path)) return;
	spawnSync("launchctl", ["unload", path], { timeout: 5_000 });
	rmSync(path, { force: true });
}

/** Next planned time per routine, for `bot plan` and the desktop. */
export function upcoming(bot: Bot, now = new Date()): { routine: string; next: string | null }[] {
	return routinesOf(bot).map((r) => {
		if (r.enabled === false) return { routine: r.id, next: null };
		if (r.at) return { routine: r.id, next: Date.parse(r.at) > now.getTime() ? new Date(r.at).toISOString() : null };
		return { routine: r.id, next: nextOccurrence(parseCron(r.cron!), now)?.toISOString() ?? null };
	});
}