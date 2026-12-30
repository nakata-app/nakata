import { homedir } from "node:os";
import type { Bot } from "../bots/bot.ts";
import {
	compactPromptText,
	formatCountdown,
	invalidateScheduleSummaryCache,
} from "../tasks/schedule-summary.ts";
import { formatLocalClock, nextCronDate, parseCronExpression } from "../tasks/session-scheduler.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TASK_PREFIX = "task-";

const fail = (content: string): ToolResultData => ({ content, isError: true });

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function whenText(bot: Bot): string {
	if (bot.at) return `once on ${bot.at.slice(0, 10)} at ${bot.at.slice(11, 16)}`;
	const [minute, hour, , , weekday] = (bot.schedule ?? "").split(" ");
	if (hour === undefined || minute === undefined) return "manual";
	const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
	return weekday === "*" ? `every day at ${time}` : `every ${DAY_NAMES[Number(weekday) % 7]} at ${time}`;
}

function describe(bot: Bot, lastText?: string): string {
	const when = whenText(bot);
	let nextSuffix = "";
	const now = new Date();
	if (bot.at) {
		const ts = Date.parse(bot.at);
		if (Number.isFinite(ts) && ts > now.getTime()) {
			nextSuffix = ` · next in ${formatCountdown(ts - now.getTime())}`;
		}
	} else if (bot.schedule) {
		const parsed = parseCronExpression(bot.schedule);
		const next = parsed ? nextCronDate(parsed, now) : null;
		if (next) {
			nextSuffix = ` · next in ${formatCountdown(next.getTime() - now.getTime())} (${formatLocalClock(next.getTime())})`;
		}
	}
	const taskLine = bot.task ? `\n    prompt: ${compactPromptText(bot.task, 200)}` : "";
	return `${bot.name.replace(TASK_PREFIX, "")}: ${when}${nextSuffix}${lastText ? ` (last: ${lastText.slice(0, 80)})` : ""}${taskLine}`;
}

export const scheduleTaskTool: Tool = {
	name: "ScheduleTask",
	description:
		"Create, list or cancel the user's scheduled tasks. A task runs your instructions " +
		"automatically at a set time while the computer is on and replies with a short result " +
		"as a desktop notification. It can search and read the web only. Use action=create for " +
		"reminders, daily briefings, monitoring and recurring checks the user asks for.",
	inputSchema: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["create", "list", "cancel"], description: "create a task, list the scheduled tasks, or cancel one by name" },
			name: { type: "string", description: "Short id: letters, digits, - or _ (create, cancel)" },
			instructions: { type: "string", description: "A plain-language request for the assistant to carry out on each run, for example \"Summarize today's weather in Istanbul\". Never a shell command (create)" },
			time: { type: "string", description: "Local time HH:MM, 24-hour (create)" },
			repeat: { type: "string", enum: ["once", "daily", "weekly"], description: "How often (create)" },
			weekday: { type: "number", description: "0=Sunday ... 6=Saturday, required when repeat=weekly" },
			date: { type: "string", description: "YYYY-MM-DD, required when repeat=once" },
		},
		required: ["action"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResultData> {
		const {
			installSchedule,
			listBots,
			loadBot,
			loadLastRun,
			removeBot,
			saveBot,
			validateBot,
		} = await import("../bots/bot.ts");
		const action = input.action;
		if (action === "list") {
			const tasks = listBots().filter((bot) => bot.name.startsWith(TASK_PREFIX) && (bot.schedule || bot.at));
			return {
				content: tasks.length
					? tasks.map((bot) => describe(bot, loadLastRun(bot.name)?.text)).join("\n")
					: "No scheduled tasks.",
			};
		}
		const slug = typeof input.name === "string" ? input.name.trim() : "";
		if (!/^[A-Za-z0-9_-]{1,30}$/.test(slug)) return fail("name must be 1-30 letters, digits, - or _");
		const name = `${TASK_PREFIX}${slug}`;
		if (action === "cancel") {
			const removed = removeBot(name, homedir());
			if (removed) invalidateScheduleSummaryCache();
			return removed ? { content: `Cancelled ${slug}.` } : fail(`No scheduled task named ${slug}.`);
		}
		if (action !== "create") return fail("action must be create, list or cancel");
		const instructions = typeof input.instructions === "string" ? input.instructions.trim() : "";
		const time = typeof input.time === "string" ? TIME_RE.exec(input.time.trim()) : null;
		if (!instructions) return fail("instructions are required");
		if (!time) return fail("time must be HH:MM in 24-hour form");
		const [hour, minute] = [Number(time[1]), Number(time[2])];
		const bot: Bot = {
			name,
			role: "You run a scheduled task for the user. Do exactly the task, then answer in a few short sentences.",
			rules: { do: ["WebSearch", "WebFetch"], ask: [], never: [] },
			task: instructions,
		};
		if (input.repeat === "once") {
			const date = typeof input.date === "string" ? input.date.trim() : "";
			if (!DATE_RE.test(date)) return fail("date must be YYYY-MM-DD when repeat is once");
			bot.at = `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
		} else if (input.repeat === "daily") {
			bot.schedule = `${minute} ${hour} * * *`;
		} else if (input.repeat === "weekly") {
			const weekday = input.weekday;
			if (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) return fail("weekday must be 0-6 when repeat is weekly");
			bot.schedule = `${minute} ${hour} * * ${weekday}`;
		} else {
			return fail("repeat must be once, daily or weekly");
		}
		const problem = validateBot(bot) ?? (saveBot(bot), await installSchedule(bot));
		if (problem) {
			removeBot(name);
			return fail(problem);
		}
		invalidateScheduleSummaryCache();
		return { content: `Scheduled ${describe(loadBot(name)!, loadLastRun(name)?.text)}. It runs while this computer is on and you get a desktop notification with the result.` };
	},
};
