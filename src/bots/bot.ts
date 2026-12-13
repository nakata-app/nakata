import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { nakataEnv } from "../compat/nakata-env.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import { cronError } from "./cron.ts";
import { allowedToolRules, outwardAskPatterns, usableTools, type BotPolicy } from "./scope.ts";

export interface BotRules {
	/** Runs without asking. Default closed: an empty list means no tools. */
	do: string[];
	/** Usable, but every call waits in the approval queue. */
	ask: string[];
	/** Never available, whatever else says. */
	never: string[];
}

/** A rule the bot learned from feedback (written by the desktop app). */
export interface BotLesson {
	text: string;
	source?: string;
	createdAt?: string;
	wins?: number;
	losses?: number;
	active?: boolean;
}

/** One planned job: a cron schedule (or a one-time `at`) and what to do. */
export interface Routine {
	id: string;
	cron?: string;
	at?: string;
	task: string;
	/** Runs missed (Mac off or asleep, or busy past its time): skip them, or run once. */
	catchup?: "skip" | "once";
	enabled?: boolean;
}

export interface Bot {
	name: string;
	role: string;
	rules: BotRules;
	/** Self-improvement: learned rules and whether to use them (default on). */
	lessons?: BotLesson[];
	learn?: boolean;
	/** Legacy single schedule (still honored; new bots use `routines`). */
	schedule?: string;
	task?: string;
	at?: string;
	model?: string;
	/** Working folder; file writes outside it wait for approval. Default bots/work/<name>. */
	cwd?: string;
	routines?: Routine[];
	/** Bots this one may hand work to (BotSend). */
	talksTo?: string[];
	/** How long an approval may wait before it counts as denied (default 60). */
	approvalTimeoutMin?: number;
	/** Wall-clock cap for one run (default 30). */
	maxMinutes?: number;
	/** Short system prompt when every tool is a core tool (default on; false opts out). */
	lean?: boolean;
	/** Bash in `do` runs freely even when the bot reads untrusted input (default off). */
	trustBash?: boolean;
}

export const MAX_SCHEDULED_BOTS = 10;
export const MAX_ROUTINES_PER_BOT = 12;

export interface LastRun {
	at: string;
	ok: boolean;
	text: string;
}

const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ROUTINE_ID_RE = /^[A-Za-z0-9_-]{1,30}$/;

export const botsDir = (home = homedir()) => join(nakataStateHome(home), "bots");
export const approvalsDir = (home = homedir()) => join(botsDir(home), "approvals");
const botPath = (name: string, home = homedir()) => join(botsDir(home), `${name}.json`);

export function botWorkDir(bot: Pick<Bot, "name" | "cwd">, home = homedir()): string {
	const dir = bot.cwd?.trim() || join(botsDir(home), "work", bot.name);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

const launchLabel = (name: string) => `com.nakata.bot.${name}`;
const plistPath = (name: string, home = homedir()) =>
	join(home, "Library", "LaunchAgents", `${launchLabel(name)}.plist`);

/** The bot's plan: its routines, with a legacy schedule/at read as one. */
export function routinesOf(bot: Bot): Routine[] {
	if (bot.routines) return bot.routines;
	if (bot.schedule && bot.task) return [{ id: "default", cron: bot.schedule, task: bot.task, catchup: "once" }];
	if (bot.at && bot.task) return [{ id: "once", at: bot.at, task: bot.task, catchup: "once" }];
	return [];
}

export function isScheduled(bot: Bot): boolean {
	return routinesOf(bot).some((r) => r.enabled !== false);
}

function validateRoutines(bot: Bot): string | null {
	const routines = routinesOf(bot);
	if (routines.length > MAX_ROUTINES_PER_BOT) return `at most ${MAX_ROUTINES_PER_BOT} routines per bot`;
	const ids = new Set<string>();
	for (const r of routines) {
		if (!ROUTINE_ID_RE.test(r.id)) return `routine id must be 1-30 letters, digits, _ or -: ${r.id}`;
		if (ids.has(r.id)) return `duplicate routine id: ${r.id}`;
		ids.add(r.id);
		if (!r.task?.trim()) return `routine ${r.id} needs a task`;
		if (Boolean(r.cron) === Boolean(r.at)) return `routine ${r.id} needs either a cron schedule or a one-time date`;
		if (r.cron) {
			const problem = cronError(r.cron);
			if (problem) return `routine ${r.id}: ${problem}`;
		}
		if (r.at && Number.isNaN(Date.parse(r.at))) return `routine ${r.id}: the one-time date is not a date`;
		if (r.catchup && r.catchup !== "skip" && r.catchup !== "once") return `routine ${r.id}: catchup must be skip or once`;
	}
	return null;
}

export function validateBot(bot: Bot, home = homedir()): string | null {
	if (!NAME_RE.test(bot.name)) return "name must be 1-40 chars of letters, digits, _ or -";
	if (!bot.role.trim()) return "role is required";
	if ((bot.schedule || bot.at) && !bot.task?.trim()) return "a schedule needs a task";
	if (bot.schedule && bot.at) return "use either a schedule or a one-time date, not both";
	if (bot.at && !bot.routines && !(Date.parse(bot.at) > Date.now())) return "the one-time date must be in the future";
	if (bot.schedule && !bot.routines) {
		const problem = cronError(bot.schedule);
		if (problem) return `schedule: ${problem}`;
	}
	const routineProblem = validateRoutines(bot);
	if (routineProblem) return routineProblem;
	if (isScheduled(bot) && listBots(home).filter((other) => isScheduled(other) && other.name !== bot.name).length >= MAX_SCHEDULED_BOTS) {
		return `at most ${MAX_SCHEDULED_BOTS} scheduled bots are allowed`;
	}
	const overlap = [...bot.rules.do, ...bot.rules.ask].filter((tool) => bot.rules.never.includes(tool));
	if (overlap.length) return `tool in both an allowed list and never: ${overlap.join(", ")}`;
	for (const peer of bot.talksTo ?? []) if (!NAME_RE.test(peer) || peer === bot.name) return `talksTo has an invalid bot: ${peer}`;
	if (bot.cwd !== undefined && bot.cwd.trim()) {
		if (!bot.cwd.startsWith("/")) return "cwd must be an absolute path";
		if (containsStateDir(bot.cwd, home)) return "cwd cannot contain Nakata's own folder (~/.nakata): a bot may write freely in its folder";
	}
	return null;
}

/** Whether a folder is ~/.nakata or one of its ancestors (~, /Users, /). */
export function containsStateDir(cwd: string, home = homedir()): boolean {
	const state = nakataStateHome(home).replace(/\/+$/, "");
	const dir = cwd.trim().replace(/\/+$/, "") || "/";
	return dir === "/" || state === dir || state.startsWith(`${dir}/`);
}

export function saveBot(bot: Bot, home = homedir()): void {
	mkdirSync(botsDir(home), { recursive: true, mode: 0o700 });
	writeFileSync(botPath(bot.name, home), `${JSON.stringify(bot, null, 2)}\n`, { mode: 0o600 });
}

export function loadBot(name: string, home = homedir()): Bot | null {
	if (!NAME_RE.test(name) || !existsSync(botPath(name, home))) return null;
	try {
		const bot = JSON.parse(readFileSync(botPath(name, home), "utf8")) as Bot;
		// Desktop-only personas and task state files carry no rules: give them the
		// shape the runner expects instead of crashing on a missing field.
		if (typeof bot.role !== "string") return null;
		bot.rules = { do: bot.rules?.do ?? [], ask: bot.rules?.ask ?? [], never: bot.rules?.never ?? [] };
		return bot;
	} catch {
		return null;
	}
}

export function listBots(home = homedir()): Bot[] {
	if (!existsSync(botsDir(home))) return [];
	return readdirSync(botsDir(home))
		.filter((file) => file.endsWith(".json") && file !== "notify.json")
		.map((file) => loadBot(file.slice(0, -5), home))
		.filter((bot): bot is Bot => bot !== null)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Best active lessons, as injected into the bot's prompt (max 8). */
export function activeLessons(bot: Bot): BotLesson[] {
	if (bot.learn === false) return [];
	const score = (l: BotLesson) => (l.wins ?? 0) * 2 - (l.losses ?? 0) * 3;
	return (bot.lessons ?? [])
		.filter((l) => l.active !== false && typeof l.text === "string" && l.text.trim())
		.sort((a, b) => score(b) - score(a) || String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
		.slice(0, 8);
}

function lessonLine(bot: Bot): string {
	const lessons = activeLessons(bot);
	return lessons.length
		? `\n\nLessons learned from this user's feedback (follow them):\n${lessons.map((l) => `- ${l.text.trim()}`).join("\n")}`
		: "";
}

/** Extra tools a bot gets from its own settings (BotSend when it may talk to others). */
export function implicitTools(bot: Bot): string[] {
	return bot.talksTo?.length ? ["BotSend"] : [];
}

function scopeLine(bot: Bot, cwd: string): string {
	const tools = usableTools(bot.rules, implicitTools(bot));
	const lines = [
		tools.length ? `Tools you may use: ${tools.join(", ")}.` : "You have no tools in this run: answer from what you know.",
		bot.rules.ask.length ? `These need the owner's approval each time (the call waits until they decide): ${bot.rules.ask.join(", ")}.` : "",
		"Outward actions (sending messages, pushing, deleting, payments, logging in) also wait for the owner's approval. If one is denied or times out, do not retry it another way: say what you wanted to do and why in your final answer.",
		`Your working folder is ${cwd}; writing outside it needs approval.`,
		bot.talksTo?.length ? `You can hand work to these bots with BotSend: ${bot.talksTo.join(", ")}. Their answers come back to you in a later run.` : "",
	];
	return `\n\n${lines.filter(Boolean).join(" ")}`;
}

export function botPolicy(bot: Bot, runId: string, home = homedir(), trigger?: string): BotPolicy {
	return {
		bot: bot.name,
		runId,
		approvalDir: approvalsDir(home),
		approvalTimeoutMs: Math.max(1, bot.approvalTimeoutMin ?? 60) * 60_000,
		askTools: bot.rules.ask,
		askPatterns: bashAsks(bot, trigger) ? [...outwardAskPatterns(), { tool: "^Bash$", why: "is a shell command, and this bot reads untrusted input" }] : outwardAskPatterns(),
	};
}

/** Tools that bring in text the owner did not write. */
const UNTRUSTED_READERS = ["WebFetch", "WebSearch"];

/**
 * Why a run may read someone else's instructions: web tools, or a run started
 * by another person's message (the inbox). WhatsApp runs come from the
 * owner's own chat and do not count.
 */
export function untrustedInputs(bot: Bot, trigger?: string): string[] {
	const reasons = UNTRUSTED_READERS.filter((tool) => bot.rules.do.includes(tool) || bot.rules.ask.includes(tool));
	if (trigger === "inbox") reasons.push("inbox messages");
	return reasons;
}

/**
 * Outward shell commands are caught by their text, so a command hidden in a
 * script slips through. When untrusted text can steer the bot, Bash in `do`
 * asks anyway unless the owner set trustBash.
 */
export function bashAsks(bot: Bot, trigger?: string): boolean {
	return bot.rules.do.includes("Bash") && !bot.trustBash && untrustedInputs(bot, trigger).length > 0;
}

/** What the owner should know about Bash on this bot, or null. */
export function bashNotice(bot: Bot): string | null {
	const reads = untrustedInputs(bot);
	if (!bot.rules.do.includes("Bash") || !reads.length) return null;
	return bot.trustBash
		? `warning: Bash runs without asking although this bot reads ${reads.join(", ")}; a page can steer it, and a command hidden in a script is not caught`
		: `Bash asks before each command because this bot reads ${reads.join(", ")} (set trustBash to let it run freely)`;
}

/**
 * The lean registry's tools (src/cli/registry-setup.ts buildCoreRegistry, plus
 * BotSend inside bot runs); a test keeps this list in step with it.
 */
export const LEAN_TOOLS = new Set([
	"Read", "Write", "Edit", "MultiEdit", "Bash", "Glob", "Grep", "LS", "TodoWrite", "WebFetch", "WebSearch", "Weather",
	"BashOutput", "KillBash", "ToolSearch", "ScheduleTask", "EnableMcp", "Skill", "SkillManage", "ComputerUse", "BotSend",
]);

/**
 * A bot whose tools all live in the lean registry runs with the lean prompt:
 * its role and scope define it, and a tool-less run drops from ~9.9k to
 * ~2.6k input tokens (measured 2026-10-30), which a scheduled bot pays every run.
 */
export function runsLean(bot: Bot): boolean {
	return bot.lean !== false && usableTools(bot.rules, implicitTools(bot)).every((tool) => LEAN_TOOLS.has(tool));
}

/**
 * How a run picks up the bot's thread: resume the bot's own last session by
 * id, continue the folder's latest one (only safe in the bot's private
 * folder), or start fresh.
 */
export type BotSession = { resume: string } | "continue" | "fresh";

export function botRunArgs(bot: Bot, message: string, opts: { policyPath?: string; cwd?: string; context?: string; session?: BotSession } = {}): string[] {
	const cwd = opts.cwd ?? botWorkDir(bot);
	const tools = usableTools(bot.rules, implicitTools(bot));
	const allowed = allowedToolRules([...bot.rules.do, ...implicitTools(bot)], cwd);
	const session = opts.session ?? "continue";
	const args = [
		"-p",
		message,
		// The bot remembers its thread and never sees anyone else's: in its
		// private folder (bots/work/<name>) the latest session is its own; in a
		// shared folder only its own session id is safe to resume.
		...(session === "fresh" ? [] : session === "continue" ? ["--continue"] : ["--resume", session.resume]),
		"--output-format",
		"stream-json",
		"--permission-mode",
		"default",
		// Default closed: nothing outside do + ask exists for this run. "none" is
		// a name no tool has, so a bot with no tools gets an empty surface.
		"--only-tools",
		tools.length ? tools.join(",") : "none",
		"--append-system-prompt",
		`You are ${bot.name}. ${bot.role}${scopeLine(bot, cwd)}${lessonLine(bot)}${opts.context ? `\n\n${opts.context}` : ""}`,
	];
	if (allowed.length) args.push("--allowedTools", allowed.join(","));
	if (opts.policyPath) args.push("--bot-policy", opts.policyPath);
	if (bot.model) args.push("--model", bot.model);
	if (bot.rules.never.length) args.push("--disallowedTools", bot.rules.never.join(","));
	if (runsLean(bot)) args.push("--lean");
	return args;
}

export function botMention(text: string): { name: string; message: string } | null {
	const match = text.match(/^@([A-Za-z0-9_-]{1,40})\s+([\s\S]+)$/);
	return match ? { name: match[1]!, message: match[2]!.trim() } : null;
}
export function saveLastRun(name: string, last: LastRun, home = homedir()): void {
	mkdirSync(botsDir(home), { recursive: true, mode: 0o700 });
	writeFileSync(join(botsDir(home), `${name}.last`), `${JSON.stringify(last)}\n`, { mode: 0o600 });
}

export function loadLastRun(name: string, home = homedir()): LastRun | null {
	const path = join(botsDir(home), `${name}.last`);
	try {
		return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as LastRun) : null;
	} catch {
		return null;
	}
}
/** Retire a bot's pre-scheduler LaunchAgent (its plan now runs from `bot tick`). */
export function removeLegacySchedule(name: string, home = homedir()): void {
	if (!existsSync(plistPath(name, home))) return;
	spawnSync("launchctl", ["unload", plistPath(name, home)], { timeout: 5_000 });
	rmSync(plistPath(name, home), { force: true });
}

/**
 * Make sure a scheduled bot will run: the one scheduler agent (`bot tick`)
 * covers every bot's routines, so this installs it once and retires the bot's
 * old per-bot LaunchAgent. Returns a problem, or null.
 */
export async function installSchedule(bot: Bot, home = homedir()): Promise<string | null> {
	if (!isScheduled(bot)) return null;
	if (platform() !== "darwin") return "scheduling is supported on macOS only";
	const { installScheduler } = await import("./scheduler.ts");
	const problem = installScheduler(home);
	if (!problem) removeLegacySchedule(bot.name, home);
	return problem;
}

export function removeBot(name: string, home = homedir()): boolean {
	if (!loadBot(name, home)) return false;
	removeLegacySchedule(name, home);
	rmSync(botPath(name, home));
	return true;
}

/** Old plain-text log, kept for `nakata bot` users who tail it. */
export function appendBotLog(name: string, message: string, output: string, home = homedir()): void {
	mkdirSync(botsDir(home), { recursive: true, mode: 0o700 });
	appendFileSync(join(botsDir(home), `${name}.log`), `[${new Date().toISOString()}] ${message}\n${output}\n`);
}

/**
 * The CLI that runs bots: NAKATA_BIN when set, else this very program, so a
 * run started from the desktop's bundled engine is run by that engine and
 * not by whatever older `nakata` happens to be on PATH.
 */
export function botCommand(execPath = process.execPath, main = Bun.main): string[] {
	const configured = nakataEnv("BIN");
	if (configured) return [configured];
	// From source (`bun bin/nakata.ts`) the program is bun plus the script.
	return basename(execPath) === "bun" && main.endsWith(".ts") ? [execPath, main] : [execPath];
}

export function botBin(): string {
	return botCommand().join(" ");
}

/** Launch a recorded run in the background; resolves once the child is spawned. */
export function spawnDetachedRun(name: string, args: string[], env: NodeJS.ProcessEnv = process.env): number | undefined {
	const [bin, ...pre] = botCommand();
	const child = spawn(bin!, [...pre, "bot", "run", name, ...args], { detached: true, stdio: "ignore", env });
	child.unref();
	return child.pid;
}
