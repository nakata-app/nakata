import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveBot, saveLastRun } from "./bot.ts";
import { summary } from "./cli.ts";

test("bot list --json keeps `last` for the desktop's Scheduled card and adds the plan", () => {
	const home = mkdtempSync(join(tmpdir(), "bot-cli-"));
	const bot = { name: "task-brief", role: "r", rules: { do: [], ask: [], never: [] }, schedule: "0 9 * * *", task: "brief" };
	saveBot(bot, home);
	saveLastRun("task-brief", { at: "2026-10-30T06:00:00.000Z", ok: true, text: "done" }, home);
	const s = summary(bot, home);
	expect(s.last).toEqual({ at: "2026-10-30T06:00:00.000Z", ok: true, text: "done" });
	expect(s.schedule).toBe("0 9 * * *");
	expect(s.routines).toEqual([{ id: "default", cron: "0 9 * * *", task: "brief", catchup: "once" }]);
	expect(s.scheduled).toBe(true);
	expect(s.running).toBeNull();
	expect(s.pendingApprovals).toBe(0);
	expect(s.bashNotice).toBeNull();
});
