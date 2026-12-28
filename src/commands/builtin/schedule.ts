import type { LocalCommand } from "../types.ts";
import { nakataEnv } from "../../compat/nakata-env.ts";
import {
	createOneShot,
	listOneShots,
	removeOneShot,
	parseWhen,
} from "../../tasks/one-shot.ts";
import {
	cancelSessionSchedule,
	formatLocalClock,
	formatRelativeDuration,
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
	const jobs = listOneShots();
	const sessionSchedules = listSessionSchedules();
	if (jobs.length === 0 && sessionSchedules.length === 0) return "No pending one-shot jobs.";
	const sections: string[] = [];
	if (jobs.length > 0) {
		sections.push(
			jobs
				.map((j, i) => `${i + 1}. ${fmt(j.fireAt)}  ${j.task}\n   (${j.label})`)
				.join("\n"),
		);
	}
	if (sessionSchedules.length > 0) {
		const nowMs = Date.now();
		sections.push(
			"Active session schedules:\n" +
				sessionSchedules
					.map((s) => {
						const spec = s.kind === "cron" ? `cron ${s.cronExpression}` : `timer ${s.durationSeconds}s`;
						const rem = formatRelativeDuration(Math.max(0, s.nextFireAt - nowMs));
						return `• ${s.id} [${spec}] next in ${rem} (${formatLocalClock(s.nextFireAt)})  ${s.prompt.replace(/\s+/g, " ").slice(0, 80)}`;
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
			`Scheduled once at ${fmt(res.job.fireAt)}: "${task.trim()}"\n` +
			`It runs \`${bin} -p\` in the background and cleans itself up after.\n` +
			`Cancel with /schedule rm ${res.job.label}`,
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
			return res.ok
				? { content: `Cancelled ${label}.` }
				: { content: `Cancel failed: ${res.error}`, isError: true };
		}
		const whenToken = args[0]!;
		const task = args.slice(1).join(" ");
		return scheduleOnce(whenToken, task);
	},
};
