import { approvalsDir, bashNotice, installSchedule, isScheduled, listBots, loadBot, loadLastRun, removeBot, routinesOf, saveBot, spawnDetachedRun, validateBot, type Bot, type Routine } from "./bot.ts";
import { decideApproval, listApprovals } from "./approvals.ts";
import { MAX_HOPS, postMessage, readBoard } from "./board.ts";
import { executeRun, runningRunId } from "./execute.ts";
import { installPoller, pollInbox, saveInboxConfig } from "./inbox.ts";
import { loadNotifyConfig, saveNotifyConfig } from "./notify.ts";
import { isRunId, listRuns, loadRun, newRunId, readRunEvents, type RunTrigger } from "./runs.ts";
import { installScheduler, markTick, schedulerStatus, tick, uninstallScheduler, upcoming } from "./scheduler.ts";

const split = (value: string | undefined) => (value ? value.split(",").map((x) => x.trim()).filter(Boolean) : []);

function flag(args: string[], name: string): string | undefined {
	const end = args.indexOf("--");
	const i = args.indexOf(name);
	return i === -1 || (end !== -1 && i > end) ? undefined : args[i + 1];
}

const has = (args: string[], name: string) => {
	const end = args.indexOf("--");
	const i = args.indexOf(name);
	return i !== -1 && (end === -1 || i < end);
};

/** Free text: everything after `--`, else the words that are not flags. */
function message(args: string[], valueFlags: string[]): string {
	const end = args.indexOf("--");
	if (end !== -1) return args.slice(end + 1).join(" ").trim();
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (valueFlags.includes(args[i]!)) i++;
		else if (!args[i]!.startsWith("--")) out.push(args[i]!);
	}
	return out.join(" ").trim();
}

const json = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

export function summary(bot: Bot, home?: string) {
	const runs = listRuns(bot.name, home, 1);
	return {
		...bot,
		// The desktop's Scheduled card reads `last` (it predates run records).
		last: loadLastRun(bot.name, home),
		routines: routinesOf(bot),
		scheduled: isScheduled(bot),
		running: runningRunId(bot.name, home),
		next: upcoming(bot),
		lastRun: runs[0] ?? null,
		pendingApprovals: listApprovals(approvalsDir(home), { bot: bot.name, status: "pending" }).length,
		bashNotice: bashNotice(bot),
	};
}

const RUN_FLAGS = ["--run-id", "--trigger", "--routine", "--from", "--reply-to", "--hops", "--planned-at"];

export async function botMain(args: string[]): Promise<number> {
	const [command, name, ...rest] = args;
	if (command === "list") {
		if (name === "--json") {
			json(listBots().map((bot) => summary(bot)));
			return 0;
		}
		for (const bot of listBots()) {
			const plan = routinesOf(bot).map((r) => r.cron ?? r.at).join("; ") || "-";
			process.stdout.write(`${bot.name}\t${plan}\tdo: ${bot.rules.do.join(",") || "-"}\task: ${bot.rules.ask.join(",") || "-"}\tnever: ${bot.rules.never.join(",") || "-"}\n`);
		}
		return 0;
	}
	if (command === "show" && name) {
		const bot = loadBot(name);
		if (!bot) return fail(`no bot named ${name}`);
		json({ ...summary(bot), runs: listRuns(name, undefined, Number(flag(rest, "--limit") ?? 20)), approvals: listApprovals(approvalsDir(), { bot: name }).slice(0, 20) });
		return 0;
	}
	if (command === "create" && name) {
		const existing = loadBot(name);
		const bot: Bot = {
			...existing,
			name,
			role: flag(rest, "--role") ?? existing?.role ?? "",
			rules: {
				do: flag(rest, "--do") !== undefined ? split(flag(rest, "--do")) : existing?.rules.do ?? [],
				ask: flag(rest, "--ask") !== undefined ? split(flag(rest, "--ask")) : existing?.rules.ask ?? [],
				never: flag(rest, "--never") !== undefined ? split(flag(rest, "--never")) : existing?.rules.never ?? [],
			},
			schedule: flag(rest, "--schedule") ?? existing?.schedule,
			task: flag(rest, "--task") ?? existing?.task,
			at: flag(rest, "--at") ?? existing?.at,
			model: flag(rest, "--model") ?? existing?.model,
			cwd: flag(rest, "--cwd") ?? existing?.cwd,
			talksTo: flag(rest, "--talks-to") !== undefined ? split(flag(rest, "--talks-to")) : existing?.talksTo,
			trustBash: has(rest, "--trust-bash") ? true : has(rest, "--no-trust-bash") ? undefined : existing?.trustBash,
		};
		const problem = validateBot(bot);
		if (problem) return fail(problem);
		saveBot(bot);
		const scheduleProblem = await installSchedule(bot);
		if (scheduleProblem) return fail(scheduleProblem);
		process.stdout.write(`bot ${name} saved${isScheduled(bot) ? ", scheduled" : ""}\n`);
		const notice = bashNotice(bot);
		if (notice) process.stderr.write(`${notice}\n`);
		return 0;
	}
	if (command === "plan" && name) {
		const bot = loadBot(name);
		if (!bot) return fail(`no bot named ${name}`);
		const given = flag(rest, "--json");
		if (given !== undefined) {
			let routines: Routine[];
			try {
				routines = JSON.parse(given) as Routine[];
				if (!Array.isArray(routines)) throw new Error("expected a JSON array");
			} catch (error) {
				return fail(`--json: ${error instanceof Error ? error.message : String(error)}`);
			}
			const next: Bot = { ...bot, routines, schedule: undefined, at: undefined, task: routines.length ? bot.task : undefined };
			const problem = validateBot(next);
			if (problem) return fail(problem);
			saveBot(next);
			const scheduleProblem = has(rest, "--no-install") ? null : await installSchedule(next);
			if (scheduleProblem) return fail(scheduleProblem);
			json({ routines: routinesOf(next), next: upcoming(next) });
			return 0;
		}
		json({ routines: routinesOf(bot), next: upcoming(bot) });
		return 0;
	}
	if (command === "run" && name) {
		const bot = loadBot(name);
		if (!bot) return fail(`no bot named ${name}`);
		const text = message(rest, RUN_FLAGS) || bot.task;
		if (!text) return fail("give a message or set a task on the bot");
		const trigger = (flag(rest, "--trigger") ?? (process.env.NAKATA_BOT === "1" ? "schedule" : "manual")) as RunTrigger;
		const runId = flag(rest, "--run-id") ?? newRunId();
		if (!isRunId(runId)) return fail(`bad run id: ${runId}`);
		if (has(rest, "--detach")) {
			const forwarded: string[] = ["--run-id", runId, "--trigger", trigger];
			for (const f of ["--routine", "--from", "--reply-to", "--hops", "--planned-at"]) if (flag(rest, f) !== undefined) forwarded.push(f, flag(rest, f)!);
			const pid = spawnDetachedRun(name, [...forwarded, "--", text]);
			json({ runId, pid });
			return 0;
		}
		const record = await executeRun(bot, text, {
			trigger,
			runId,
			routine: flag(rest, "--routine"),
			from: flag(rest, "--from"),
			replyTo: flag(rest, "--reply-to"),
			hops: Number(flag(rest, "--hops") ?? 0),
			plannedAt: flag(rest, "--planned-at"),
		});
		if (has(rest, "--json")) json(record);
		else process.stdout.write(`${record.result || record.error || record.status}\n`);
		if (process.env.NAKATA_BOT === "1") {
			const { desktopNotice } = await import("./notify.ts");
			desktopNotice(bot.name, record.result || record.error || record.status);
		}
		if (bot.at && !bot.routines && process.env.NAKATA_BOT === "1" && record.status === "ok") removeBot(bot.name);
		return record.status === "ok" ? 0 : 1;
	}
	if (command === "runs" && name) {
		const runs = listRuns(name, undefined, Number(flag(rest, "--limit") ?? 50));
		if (has(rest, "--json")) json(runs);
		else for (const r of runs) process.stdout.write(`${r.id}\t${r.status}\t${r.trigger}${r.routine ? `/${r.routine}` : ""}\t${r.tools.length} tools\t${(r.result || r.error || "").replace(/\s+/g, " ").slice(0, 80)}\n`);
		return 0;
	}
	if (command === "run-show" && name && rest[0]) {
		const record = loadRun(name, rest[0]);
		if (!record) return fail(`no run ${rest[0]} for ${name}`);
		const from = Number(flag(rest, "--events-from") ?? -1);
		json(from >= 0 ? { record, events: readRunEvents(name, rest[0], from), approvals: listApprovals(approvalsDir(), { runId: rest[0] }) } : record);
		return 0;
	}
	if (command === "approvals") {
		const all = [name, ...rest].includes("--all");
		const bot = flag([name ?? "", ...rest], "--bot");
		const list = listApprovals(approvalsDir(), { status: all ? undefined : "pending", bot });
		if ([name, ...rest].includes("--json")) json(list);
		else for (const a of list) process.stdout.write(`${a.id}\t${a.status}\t${a.bot}\t${a.summary}\t(${a.why})\n`);
		return 0;
	}
	if ((command === "approve" || command === "deny") && name) {
		const ok = decideApproval(approvalsDir(), name, command, "owner", rest.join(" ").trim() || undefined);
		return ok ? 0 : fail(`no pending approval ${name}`);
	}
	if (command === "tick") {
		markTick();
		const result = tick();
		if (result.started.length || result.missed.length || result.delivered.length || result.deferred.length) {
			process.stdout.write(`[${new Date().toISOString()}] ${JSON.stringify(result)}\n`);
		}
		return 0;
	}
	if (command === "scheduler") {
		if (name === "install") {
			const problem = installScheduler();
			if (problem) return fail(problem);
		} else if (name === "uninstall") {
			uninstallScheduler();
		} else if (name !== "status") {
			return fail("usage: nakata bot scheduler install | status | uninstall");
		}
		json(schedulerStatus());
		return 0;
	}
	if (command === "board") {
		const messages = readBoard().slice(-Number(flag([name ?? "", ...rest], "--limit") ?? 100));
		if ([name, ...rest].includes("--json")) json(messages);
		else for (const m of messages) process.stdout.write(`${m.at.slice(0, 16)}\t${m.from} → ${m.to}\t${m.kind}${m.status ? ` (${m.status})` : ""}\t${m.text.replace(/\s+/g, " ").slice(0, 100)}\n`);
		return 0;
	}
	if (command === "send" && name && rest[0]) {
		// The owner hands a bot a task through the board (same path bots use).
		const to = name;
		if (!loadBot(to)) return fail(`no bot named ${to}`);
		const text = rest.join(" ").trim();
		const posted = postMessage({ from: "owner", to, kind: "task", text, hops: 0 });
		const runId = newRunId();
		spawnDetachedRun(to, ["--run-id", runId, "--trigger", "bot", "--from", "owner", "--reply-to", posted.id, "--hops", "0", "--", text]);
		json({ id: posted.id, runId });
		return 0;
	}
	if (command === "notify") {
		if (name === "whatsapp" && rest[0]) {
			saveNotifyConfig({ ...loadNotifyConfig(), whatsapp: { recipient: rest[0], url: flag(rest, "--url") } });
		} else if (name === "off") {
			saveNotifyConfig({});
		} else if (name !== "status") {
			return fail("usage: nakata bot notify whatsapp <recipient> [--url <bridge>] | off | status");
		}
		json(loadNotifyConfig());
		return 0;
	}
	if (command === "inbox" && name && rest[0]) {
		saveInboxConfig({ url: name, secret: rest[0] });
		return 0;
	}
	if (command === "poll" && name) {
		const outcome = await pollInbox(name);
		process.stdout.write(`${outcome}\n`);
		return /failed|no bot|not configured/.test(outcome) ? 1 : 0;
	}
	if (command === "poll-install" && name) {
		const problem = installPoller(name);
		return problem ? fail(problem) : 0;
	}
	if (command === "rm" && name) {
		return removeBot(name) ? 0 : fail(`no bot named ${name}`);
	}
	return fail(
		"usage: nakata bot list [--json] | show <name> | create <name> --role <text> [--do a,b] [--ask a,b] [--never a,b] [--model <id>] [--cwd <dir>] [--talks-to a,b] [--trust-bash|--no-trust-bash] [--at <iso-time>] [--schedule '0 9 * * *' --task <text>]" +
			" | plan <name> [--json '<routines>'] | run <name> [--detach] [--json] [message] | runs <name> | run-show <name> <run-id> [--events-from n]" +
			" | approvals [--all] | approve <id> | deny <id> | board | send <bot> <task> | tick | scheduler install|status|uninstall" +
			` | notify whatsapp <recipient>|off | inbox <url> <secret> | poll <name> | poll-install <name> | rm <name>  (hand-offs stop after ${MAX_HOPS} hops)`,
	);
}

function fail(message: string): number {
	process.stderr.write(`${message}\n`);
	return 1;
}
