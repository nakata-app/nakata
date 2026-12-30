import type { LocalCommand } from "../types.ts";
import { nakataEnv } from "../../compat/nakata-env.ts";
import {
	createOneShot,
	listOneShots,
	removeOneShot,
	parseWhen,
} from "../../tasks/one-shot.ts";
import {
	cancelScheduledItem,
	compactPromptText,
	formatCountdown,
	formatScheduleCadence,
	invalidateScheduleSummaryCache,
	listAllScheduledItems,
} from "../../tasks/schedule-summary.ts";
import {
	cancelSessionSchedule,
	formatLocalClock,
	listSessionSchedules,
} from "../../tasks/session-scheduler.ts";

const USAGE =
	"Usage:\n" +
	"  /schedule <when> <task>   run once at <when>: 30m, 5h, or HH:MM (e.g. 23:00)\n" +
	"  /schedule list            show pending one-shot jobs\n" +
	"  /schedule rm <n|label>    cancel job by list number or label\n" +
	"  /schedule                 open the interactive picker (TUI)";

function fmt(d: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function renderScheduleList(): string {
	invalidateScheduleSummaryCache();
	const nowMs = Date.now();
	const jobs = listOneShots();
	const sessionSchedules = listSessionSchedules();
	const allItems = listAllScheduledItems(nowMs);
	const persistentCrons = allItems.filter((item) => item.source === "cron");
	const otherActive = allItems.filter(
		(item) => item.source === "loop" || item.source === "wakeup" || item.source === "task",
	);

	if (
		jobs.length === 0 &&
		sessionSchedules.length === 0 &&
		persistentCrons.length === 0 &&
		otherActive.length === 0
	) {
		return "No pending one-shot jobs.";
	}
	const sections: string[] = [];
	if (jobs.length > 0) {
		sections.push(
			"One-shot jobs:\n" +
				jobs
					.map((j, i) => {
						const rem = formatCountdown(Math.max(0, j.fireAt.getTime() - nowMs));
						return `${i + 1}. ${fmt(j.fireAt)} (in ${rem})  ${compactPromptText(j.task, 140)}\n   (${j.label})`;
					})
					.join("\n"),
		);
	}
	if (sessionSchedules.length > 0) {
		sections.push(
			"Active session schedules:\n" +
				sessionSchedules
					.map((s) => {
						const cadence = formatScheduleCadence({
							cronExpression: s.cronExpression,
							durationSeconds: s.durationSeconds,
						});
						const rem = formatCountdown(Math.max(0, s.nextFireAt - nowMs));
						return `• ${s.id} [${cadence}] next in ${rem} (${formatLocalClock(s.nextFireAt)})\n    prompt: ${compactPromptText(s.prompt, 180)}`;
					})
					.join("\n"),
		);
	}
	if (persistentCrons.length > 0) {
		sections.push(
			"Persistent cron jobs:\n" +
				persistentCrons
					.map((c) => {
						const when =
							c.remainingMs !== null
								? `next in ${c.remainingText}${c.clockText ? ` (${c.clockText})` : ""}`
								: c.remainingText;
						const expr =
							c.cronExpression && !c.cadence.includes(c.cronExpression)
								? ` (${c.cronExpression})`
								: "";
						return `• ${c.title} [${c.cadence}${expr} · ${c.status}] ${when}\n    prompt: ${compactPromptText(c.prompt, 180)}`;
					})
					.join("\n"),
		);
	}
	if (otherActive.length > 0) {
		sections.push(
			"Other active schedules:\n" +
				otherActive
					.map((item) => {
						const when =
							item.remainingMs !== null
								? `next in ${item.remainingText}${item.clockText ? ` (${item.clockText})` : ""}`
								: item.remainingText;
						return `• ${item.title} [${item.source} · ${item.cadence}] ${when}\n    prompt: ${compactPromptText(item.prompt, 180)}`;
					})
					.join("\n"),
		);
	}
	return sections.join("\n\n");
}

/** Shared by the args form and the TUI picker chain. */
export function scheduleOnce(whenToken: string, task: string): { content: string; isError?: boolean } {
	const now = new Date();
	const fireAt = parseWhen(whenToken, now);
	if (!fireAt) {
		return { content: `Invalid time "${whenToken}". Use 30m, 5h, or HH:MM.\n${USAGE}`, isError: true };
	}
	if (!task.trim()) {
		return { content: `Task is empty.\n${USAGE}`, isError: true };
	}
	const bin = nakataEnv("BIN") ?? "nakata";
	const res = createOneShot(fireAt, task.trim(), bin, now);
	if (!res.ok) return { content: `Schedule failed: ${res.error}`, isError: true };
	return {
		content:
			`Scheduled once in ${formatCountdown(Math.max(0, res.job.fireAt.getTime() - now.getTime()))} (${fmt(res.job.fireAt)}): "${task.trim()}"\n` +
			`It runs \`${bin} -p\` in the background and cleans itself up after.\n` +
			`Inspect with /cron or cancel with /schedule rm ${res.job.label}`,
	};
}

export const scheduleCommand: LocalCommand = {
	type: "local",
	name: "schedule",
	description:
		"Run a task ONCE at a future time (e.g. /schedule 5h run the tests). /schedule list, /schedule rm <n>.",
	async execute(input) {
		const args = input.args;
		if (args.length === 0) {
			// Bare /schedule in the TUI is intercepted by the picker chain before
			// reaching here; this text is what headless (-p) users see.
			return { content: USAGE };
		}
		if (args[0] === "list") {
			return { content: renderScheduleList() };
		}
		if (args[0] === "rm") {
			const target = args[1];
			if (!target) return { content: USAGE, isError: true };
			const cancelledSession = cancelSessionSchedule(target);
			if (cancelledSession) {
				return { content: `Cancelled session schedule ${cancelledSession.id}.` };
			}
			const jobs = listOneShots();
			const byIndex = /^\d+$/.test(target) ? jobs[parseInt(target, 10) - 1] : undefined;
			const label = byIndex ? byIndex.label : target;
			const res = removeOneShot(label);
			if (res.ok) return { content: `Cancelled ${label}.` };
			const fallback = cancelScheduledItem(target);
			if (fallback.ok) return { content: fallback.message };
			return { content: `Cancel failed: ${res.error}`, isError: true };
		}
		const whenToken = args[0]!;
		const task = args.slice(1).join(" ");
		return scheduleOnce(whenToken, task);
	},
};
