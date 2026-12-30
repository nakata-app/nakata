import type { LocalCommand } from "../types.ts";
import {
	cancelScheduledItem,
	invalidateScheduleSummaryCache,
	listAllScheduledItems,
	renderUnifiedScheduleList,
} from "../../tasks/schedule-summary.ts";

const USAGE =
	"Usage:\n" +
	"  /cron                  open the interactive schedule & cron inspector (TUI) or list all\n" +
	"  /cron list             list every active timer, /loop, and persistent cron with countdown & prompt\n" +
	"  /cron rm <id|number>   cancel/delete a schedule or cron by id or list number\n" +
	"  /cron refresh          re-scan persistent launchd/crontab jobs";

export const cronCommand: LocalCommand = {
	type: "local",
	name: "cron",
	description:
		"Inspect and manage active crons, timers, and loops with live countdowns and full prompt content.",
	async execute(input) {
		const args = input.args;
		const sub = (args[0] ?? "").toLowerCase();

		if (!sub || sub === "list" || sub === "ls" || sub === "status") {
			invalidateScheduleSummaryCache();
			return { content: renderUnifiedScheduleList() };
		}

		if (sub === "refresh") {
			invalidateScheduleSummaryCache();
			return { content: renderUnifiedScheduleList() };
		}

		if (sub === "rm" || sub === "remove" || sub === "delete" || sub === "cancel" || sub === "stop") {
			const target = args[1]?.trim();
			if (!target) {
				return { content: USAGE, isError: true };
			}
			invalidateScheduleSummaryCache();
			const all = listAllScheduledItems();
			let resolved = target;
			if (/^\d+$/.test(target)) {
				const idx = Number.parseInt(target, 10) - 1;
				const picked = all[idx];
				if (!picked) {
					return {
						content: `No schedule at index ${target} (${all.length} active). Run /cron list first.`,
						isError: true,
					};
				}
				resolved = picked.uid;
			}
			const res = cancelScheduledItem(resolved);
			return { content: res.message, isError: !res.ok };
		}

		return { content: USAGE, isError: true };
	},
};
