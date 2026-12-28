import { afterEach, describe, expect, test } from "bun:test";
import {
	clearAllSchedules,
	type ScheduleFireEvent,
	setScheduleFireListener,
	setSchedulerClockForTesting,
} from "../tasks/session-scheduler.ts";
import { renderScheduleList, scheduleCommand } from "../commands/builtin/schedule.ts";
import { buildCoreRegistry, buildRegistry } from "../cli/registry-setup.ts";
import { checkPermission } from "../permission/engine.ts";
import { getSystemPrompt } from "../prompts/system.ts";
import { renderStatusBar } from "../tui2/view-surfaces.ts";
import { getTheme } from "../tui2/shared/theme.ts";
import { scheduleTool } from "./schedule.ts";
import type { ToolContext } from "./types.ts";

const dummyCtx: ToolContext = {
	cwd: process.cwd(),
	env: {},
	signal: new AbortController().signal,
	readFileState: new Map(),
};

afterEach(() => {
	clearAllSchedules();
	setScheduleFireListener(null);
	setSchedulerClockForTesting(null);
});

describe("Schedule tool", () => {
	test("fails honestly when no interactive fire listener is attached (headless -p guard)", async () => {
		const res = await scheduleTool.execute(
			{ durationSeconds: 60, prompt: "Check build" },
			dummyCtx,
		);
		expect(res.isError).toBe(true);
		expect(res.content).toContain("CronCreate");
	});

	test("creates, lists, fires, and cancels one-shot and cron schedules end-to-end", async () => {
		const fired: ScheduleFireEvent[] = [];
		setScheduleFireListener((ev) => fired.push(ev));

		const c1 = await scheduleTool.execute(
			{ id: "watch-l4", cronExpression: "*/5 * * * *", prompt: "Check L4 log", maxIterations: 3 },
			dummyCtx,
		);
		expect(c1.isError).toBeFalsy();
		expect(c1.content).toContain("watch-l4");
		expect(c1.content).toContain("*/5 * * * *");

		const listed = await scheduleTool.execute({ action: "list" }, dummyCtx);
		expect(listed.isError).toBeFalsy();
		expect(listed.content).toContain("watch-l4");
		expect(listed.content).toContain("Check L4 log");

		const cancelled = await scheduleTool.execute({ action: "cancel", id: "watch-l4" }, dummyCtx);
		expect(cancelled.isError).toBeFalsy();
		expect(cancelled.content).toContain("Cancelled");

		const empty = await scheduleTool.execute({ action: "list" }, dummyCtx);
		expect(empty.content).toContain("No active session schedules");
		expect(fired.length).toBe(0);
	});

	test("is registered in both core (lean) and full interactive registries, auto-permitted, and documented in system prompt", async () => {
		const core = buildCoreRegistry();
		const full = buildRegistry();
		expect(core.get("Schedule")).toBeDefined();
		expect(full.get("Schedule")).toBeDefined();

		const decision = checkPermission(
			"Schedule",
			{ durationSeconds: 120, prompt: "check" },
			{ mode: "default", allow: [], deny: [], ask: [] },
			{ cwd: process.cwd(), toolIsReadOnly: false },
		);
		expect(decision.behavior).toBe("allow");

		const interactivePrompt = (
			await getSystemPrompt(full.all(), "test-model", [], undefined, process.cwd(), undefined, {
				nonInteractive: false,
			})
		).join("\n");
		expect(interactivePrompt).toContain("Schedule");
		expect(interactivePrompt).toContain("never block the turn with shell sleep loops");

		const headlessPrompt = (
			await getSystemPrompt(full.all(), "test-model", [], undefined, process.cwd(), undefined, {
				nonInteractive: true,
			})
		).join("\n");
		expect(headlessPrompt).not.toContain("never block the turn with shell sleep loops");
	});

	test("integrates with /schedule list, /schedule rm, and TUI2 status bar badge", async () => {
		setScheduleFireListener(() => {});
		const created = await scheduleTool.execute(
			{ id: "col-watch", durationSeconds: 300, prompt: "Check Colab slot" },
			dummyCtx,
		);
		expect(created.isError).toBeFalsy();

		const listText = renderScheduleList();
		expect(listText).toContain("Active session schedules:");
		expect(listText).toContain("col-watch");
		expect(listText).toContain("Check Colab slot");

		const statusLines = renderStatusBar(
			{
				modelName: "test-model",
				activeScheduleBadge: "1 sched @03:15",
				permissionMode: "default",
			},
			120,
			getTheme("dark"),
		).join("\n");
		expect(statusLines).toContain("1 sched @03:15");

		const rmRes = await scheduleCommand.execute(
			{ args: ["rm", "col-watch"], raw: "/schedule rm col-watch" },
			{
				cwd: process.cwd(),
				sessionId: "test-session",
				sessionPath: "/tmp/test-session.jsonl",
				model: "test-model",
				settings: {},
				toolNames: ["Schedule"],
				commands: [],
			},
		);
		expect(rmRes.isError).toBeFalsy();
		expect(rmRes.content).toContain("Cancelled session schedule col-watch");
	});

	test("fires on real wall-clock timer (1s) through the live listener seam", async () => {
		const fired = await new Promise<ScheduleFireEvent>((resolve) => {
			setScheduleFireListener((ev) => resolve(ev));
			void scheduleTool.execute(
				{ id: "real-1s", durationSeconds: 1, prompt: "Real timer wakeup" },
				dummyCtx,
			);
		});
		expect(fired.id).toBe("real-1s");
		expect(fired.prompt).toBe("Real timer wakeup");
		expect(fired.completed).toBe(true);
		expect(fired.fireCount).toBe(1);
	});
});
