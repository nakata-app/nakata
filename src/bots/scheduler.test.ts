import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveBot, type Bot } from "./bot.ts";
import { postMessage, readBoard } from "./board.ts";
import { acquireRunLock } from "./execute.ts";
import { listRuns } from "./runs.ts";
import { createTickStarter, MAX_CONCURRENT_RUNS, planTick, schedulerCommand, schedulerPlist, tick, upcoming } from "./scheduler.ts";

const bot = (name: string, overrides: Partial<Bot> = {}): Bot => ({
	name,
	role: "r",
	rules: { do: [], ask: [], never: [] },
	routines: [{ id: "hourly", cron: "0 * * * *", task: "check" }],
	...overrides,
});
const at = (s: string) => new Date(s);
const idle = () => false;

test("a routine first seen does not replay its past; then it runs on time", () => {
	const b = bot("a");
	const first = planTick([b], {}, at("2026-10-30T09:30:00"), idle);
	expect(first.actions).toEqual([]);
	const due = planTick([b], first.state, at("2026-10-30T10:01:00"), idle);
	expect(due.actions).toEqual([{ kind: "run", bot: "a", routine: "hourly", task: "check", plannedAt: at("2026-10-30T10:00:00").toISOString(), trigger: "schedule" }]);
	expect(planTick([b], due.state, at("2026-10-30T10:02:00"), idle).actions).toEqual([]);
});

test("missed runs: 'once' catches up a single run, 'skip' only records them", () => {
	const state = { "a/hourly": { through: at("2026-10-30T01:30:00").toISOString() } };
	const wake = at("2026-10-30T05:20:00"); // asleep through 02:00, 03:00, 04:00, 05:00
	const once = planTick([bot("a")], state, wake, idle).actions;
	expect(once.map((a) => [a.kind, a.kind === "run" ? a.trigger : a.kind === "missed" ? a.count : 0])).toEqual([["run", "catchup"], ["missed", 3]]);
	const skip = planTick([bot("a", { routines: [{ id: "hourly", cron: "0 * * * *", task: "check", catchup: "skip" }] })], state, wake, idle).actions;
	expect(skip).toEqual([{ kind: "missed", bot: "a", routine: "hourly", plannedAt: at("2026-10-30T05:00:00").toISOString(), count: 4 }]);
	// Woke just after one due time: that one is on time, the earlier ones missed.
	const onTime = planTick([bot("a")], state, at("2026-10-30T05:01:00"), idle).actions;
	expect(onTime.map((a) => a.kind === "run" ? a.trigger : `missed ${a.kind === "missed" ? a.count : ""}`)).toEqual(["schedule", "missed 3"]);
});

test("busy bots keep their due run, disabled routines never run, one-time dates fire once", () => {
	const state = { "a/hourly": { through: at("2026-10-30T09:30:00").toISOString() } };
	const busy = planTick([bot("a")], state, at("2026-10-30T10:01:00"), () => true);
	expect(busy.actions).toEqual([]);
	expect(busy.state["a/hourly"]!.through).toBe(state["a/hourly"]!.through);
	const off = bot("a", { routines: [{ id: "hourly", cron: "0 * * * *", task: "x", enabled: false }] });
	expect(planTick([off], state, at("2026-10-30T10:01:00"), idle).actions).toEqual([]);
	const once = bot("o", { routines: [{ id: "once", at: at("2026-10-30T10:00:00").toISOString(), task: "remind" }] });
	const fired = planTick([once], {}, at("2026-10-30T10:00:30"), idle);
	expect(fired.actions.map((a) => a.kind)).toEqual(["run"]);
	expect(planTick([once], fired.state, at("2026-10-30T11:00:00"), idle).actions).toEqual([]);
});

test("a tick starts due runs up to the cap, records missed ones and retries queued hand-offs", () => {
	const home = mkdtempSync(join(tmpdir(), "sched-"));
	const names = ["a", "b", "c"];
	for (const n of names) saveBot(bot(n), home);
	saveBot(bot("skipper", { routines: [{ id: "hourly", cron: "0 * * * *", task: "x", catchup: "skip" }] }), home);
	tick({ home, now: at("2026-10-30T08:30:00"), start: () => {} }); // first sight
	const started: string[] = [];
	const result = tick({ home, now: at("2026-10-30T10:30:00"), start: (a) => started.push(a.bot) });
	expect(started.length).toBe(MAX_CONCURRENT_RUNS);
	expect(result.deferred.length).toBe(names.length - MAX_CONCURRENT_RUNS);
	expect(listRuns("skipper", home)[0]!.status).toBe("missed");
	expect(listRuns("skipper", home)[0]!.error).toContain("2 scheduled runs missed");
	// The deferred bot runs on the next tick as a catch-up.
	const later: string[] = [];
	tick({ home, now: at("2026-10-30T10:31:00"), start: (a) => later.push(`${a.bot}:${a.kind === "run" ? a.trigger : ""}`) });
	const deferred = names.find((n) => !started.includes(n));
	expect(later).toEqual([`${deferred}:catchup`]);

	postMessage({ from: "a", to: "b", kind: "task", text: "help", hops: 1 }, home);
	const queuedHome = home;
	acquireRunLock("b", "20261030-103100-zzzz", queuedHome);
	const blocked = tick({ home: queuedHome, now: at("2026-10-30T10:32:00"), start: () => {} });
	expect(blocked.delivered).toEqual([]); // b busy (and the task too fresh anyway)
});

test("the scheduler agent fires every minute and at login, and keeps its runs alive", () => {
	const plist = schedulerPlist(["/Users/x/.local/bin/nakata"], "/Users/x");
	for (const piece of ["<string>com.nakata.bots.scheduler</string>", "<key>StartInterval</key>\n\t<integer>60</integer>", "<key>RunAtLoad</key>\n\t<true/>", "<key>AbandonProcessGroup</key>\n\t<true/>", "<string>tick</string>", "/Users/x/.nakata/bots/scheduler.log"]) {
		expect(plist).toContain(piece);
	}
	expect(plist).not.toContain("StartCalendarInterval");
	const fromSource = schedulerPlist(["/u/.bun/bin/bun", "/w/bin/nakata.ts"], "/Users/x");
	expect(fromSource).toContain("<string>/u/.bun/bin/bun</string>\n\t\t<string>/w/bin/nakata.ts</string>\n\t\t<string>bot</string>");
	expect(fromSource).not.toContain("NAKATA_BIN");
	const next = upcoming(bot("a", { routines: [{ id: "m", cron: "30 8 * * *", task: "x" }, { id: "off", cron: "0 1 * * *", task: "y", enabled: false }] }), at("2026-10-30T09:00:00"));
	expect(next[0]!.next).toBe(at("2026-10-31T08:30:00").toISOString());
	expect(next[1]!.next).toBeNull();
	expect(readFileSync).toBeDefined();
});

test("two routines of one bot due in the same tick run one after the other, none is lost", () => {
	const home = mkdtempSync(join(tmpdir(), "sched-same-"));
	saveBot(bot("solo", { routines: [{ id: "a", cron: "* * * * *", task: "x" }, { id: "b", cron: "0 * * * *", task: "y" }] }), home);
	tick({ home, now: at("2026-10-30T09:59:30"), start: () => {} });
	const first: string[] = [];
	const result = tick({ home, now: at("2026-10-30T10:00:20"), start: (a) => first.push(a.kind === "run" ? a.routine : "") });
	expect(first).toEqual(["a"]);
	expect(result.deferred).toEqual(["solo/b"]);
	// Next minute both are owed: the older one ("b", 10:00) goes first, so an
	// every-minute routine cannot starve it.
	const second: string[] = [];
	tick({ home, now: at("2026-10-30T10:01:10"), start: (a) => second.push(a.kind === "run" ? `${a.routine}:${a.trigger}` : "") });
	expect(second).toEqual(["b:schedule"]);
	const third: string[] = [];
	tick({ home, now: at("2026-10-30T10:02:10"), start: (a) => third.push(a.kind === "run" ? `${a.routine}:${a.trigger}` : "") });
	expect(third).toEqual(["a:schedule"]);
});

test("a one-time routine already run, or long past, is not run again when the scheduler first sees it", () => {
	const legacy = bot("task-x", { routines: undefined, at: "2026-10-16T20:00:00", task: "remind" });
	const now = at("2026-10-30T05:00:00");
	// The old per-bot agent ran it on the 16th: done, nothing to do.
	const done = planTick([legacy], {}, now, idle, () => at("2026-10-16T20:01:44").toISOString());
	expect(done.actions).toEqual([]);
	expect(planTick([legacy], done.state, at("2026-10-30T05:01:00"), idle, () => at("2026-10-16T20:01:44").toISOString()).actions).toEqual([]);
	// Never ran and two weeks late: recorded as missed, not run.
	const stale = planTick([legacy], {}, now, idle);
	expect(stale.actions).toEqual([{ kind: "missed", bot: "task-x", routine: "once", plannedAt: at("2026-10-16T20:00:00").toISOString(), count: 1 }]);
	expect(planTick([legacy], stale.state, at("2026-10-30T05:01:00"), idle).actions).toEqual([]);
	// An hour late (Mac asleep through it): caught up once.
	const late = bot("task-y", { routines: undefined, at: "2026-10-30T04:00:00", task: "remind" });
	expect(planTick([late], {}, now, idle).actions.map((a) => (a.kind === "run" ? a.trigger : a.kind))).toEqual(["catchup"]);
});

test("the scheduler runs a nakata that knows `bot tick`, preferring the installed one over a source checkout", () => {
	const saved = process.env.NAKATA_BIN;
	delete process.env.NAKATA_BIN;
	try {
		const source = ["/u/.bun/bin/bun", "/tmp/worktree/bin/nakata.ts"];
		expect(schedulerCommand(source, "/u/.local/bin/nakata", () => true)).toEqual(["/u/.local/bin/nakata"]);
		// The installed CLI predates the scheduler: fall back to this checkout.
		expect(schedulerCommand(source, "/u/.local/bin/nakata", (c) => c.length > 1)).toEqual(source);
		// The desktop's bundled engine is itself the program.
		expect(schedulerCommand(["/Applications/Nakata.app/Contents/MacOS/nakata"], "/u/.local/bin/nakata", () => true)).toEqual(["/Applications/Nakata.app/Contents/MacOS/nakata"]);
		expect(schedulerCommand(source, null, () => false)).toBeNull();
		// A live release reached through ~/bin/nakata: the alias outlives the
		// release folder that later deploys prune.
		const root = mkdtempSync(join(tmpdir(), "bot-alias-"));
		const release = join(root, "releases", "abc", "nakata.bin");
		mkdirSync(dirname(release), { recursive: true });
		writeFileSync(release, "");
		symlinkSync(release, join(root, "nakata.bin"));
		symlinkSync(join(root, "nakata.bin"), join(root, "nakata"));
		expect(schedulerCommand([realpathSync(release)], join(root, "nakata"), () => true)).toEqual([join(root, "nakata")]);
		expect(schedulerCommand([realpathSync(release)], join(root, "nakata"), (c) => c[0] !== join(root, "nakata"))).toEqual([realpathSync(release)]);
	} finally {
		if (saved !== undefined) process.env.NAKATA_BIN = saved;
	}
});

test("createTickStarter resolves scheduler env lazily at most once per tick across multiple runs", () => {
	let envCalls = 0;
	const launched: { name: string; env: NodeJS.ProcessEnv | undefined }[] = [];
	const starter = createTickStarter(
		(name, _args, env) => {
			launched.push({ name, env });
			return 1234;
		},
		() => {
			envCalls++;
			return { CUSTOM_KEY: "secret-val" };
		},
	);
	expect(envCalls).toBe(0);
	starter({ kind: "run", bot: "a", routine: "r1", task: "t1", plannedAt: "2026-10-30T10:00:00.000Z", trigger: "schedule" }, "run-1");
	starter({ kind: "deliver", bot: "b", messageId: "m1", from: "a", text: "hi", hops: 1 }, "run-2");
	expect(envCalls).toBe(1);
	expect(launched.length).toBe(2);
	expect(launched[0]!.env).toBe(launched[1]!.env);
	expect(launched[0]!.env?.CUSTOM_KEY).toBe("secret-val");
});

test("tick compacts an oversized board even off the :00 minute so it never grows unbounded", () => {
	const home = mkdtempSync(join(tmpdir(), "sched-compact-"));
	saveBot(bot("a"), home);
	const bPath = join(home, ".nakata", "bots", "board.jsonl");
	mkdirSync(dirname(bPath), { recursive: true });
	const lines: string[] = [];
	for (let i = 0; i < 1050; i++) {
		lines.push(
			JSON.stringify({
				op: "post",
				message: { id: `m${i}`, from: "a", to: "b", kind: "note", text: `note ${i}`, at: "2026-10-30T09:00:00.000Z", hops: 0 },
			}),
		);
	}
	writeFileSync(bPath, `${lines.join("\n")}\n`, { mode: 0o600 });
	// Run tick at :17 (not :00) — off-hour compaction should still trim back to 500.
	tick({ home, now: at("2026-10-30T10:17:00"), start: () => {} });
	expect(readBoard(home).length).toBe(500);
});
