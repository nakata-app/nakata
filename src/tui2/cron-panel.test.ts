import { afterEach, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { cronCommand } from "../commands/builtin/cron.ts";
import {
	clearAllSchedules,
	createSessionSchedule,
	listSessionSchedules,
	setScheduleFireListener,
} from "../tasks/session-scheduler.ts";
import { getTui3Theme } from "../tui3/theme.ts";
import { renderTui3View } from "../tui3/view.ts";
import { buildActivityStream } from "./activity-model.ts";
import {
	renderCronPanel,
	renderScheduleStrip,
	renderTui3ScheduleStrip,
} from "./cron-panel.ts";
import { isScheduleTriggerClick } from "./mouse-handler.ts";
import { createOverlayStore } from "./overlay-store.ts";
import { createOverlayKeyHandler } from "./shared/overlay-keys.ts";
import { toolPreview } from "./shared/reducer.ts";
import { getTheme } from "./shared/theme.ts";
import type { ActiveScheduleItem, CronPanelView, ViewState } from "./view-state.ts";

afterEach(() => {
	clearAllSchedules();
	setScheduleFireListener(null);
});

const sampleItems: ActiveScheduleItem[] = [
	{
		uid: "cron:deploy-check",
		id: "deploy-check",
		source: "cron",
		title: "deploy-check",
		cadence: "every 5 min",
		cronExpression: "*/5 * * * *",
		nextFireAt: new Date(2026, 11, 30, 21, 45, 0).getTime(),
		remainingMs: 252_000,
		remainingText: "4m 12s",
		clockText: "21:45:00",
		urgent: false,
		prompt: "Check Cloudflare Worker health endpoint and summarize any 5xx error spikes in Turkish.",
		status: "loaded · last exit 0",
		logPath: "/Users/macmini/.nakata/cron-com.nakata.cron.deploy-check.log",
		liveInSession: false,
	},
	{
		uid: "session:build-watch",
		id: "build-watch",
		source: "session",
		title: "build-watch",
		cadence: "2m timer",
		nextFireAt: new Date(2026, 11, 30, 21, 41, 30).getTime(),
		remainingMs: 45_000,
		remainingText: "45s",
		clockText: "21:41:30",
		urgent: true,
		prompt: "Verify GitHub Actions CI run finished cleanly",
		status: "in-session timer",
		liveInSession: true,
	},
];

describe("cron/schedule visibility across TUI3, TUI2, and tool cards", () => {
	test("toolPreview exposes cadence/duration AND prompt snippet for CronCreate and Schedule", () => {
		const cronPrev = toolPreview("CronCreate", {
			label: "daily-digest",
			cron_expr: "0 9 * * *",
			prompt: "Summarize unread GitHub issues and send digest",
		});
		expect(cronPrev).toContain("daily-digest");
		expect(cronPrev).toContain("daily 09:00");
		expect(cronPrev).toContain("Summarize unread GitHub issues");

		const schedPrev = toolPreview("Schedule", {
			id: "watch-ci",
			cronExpression: "*/5 * * * *",
			prompt: "Poll CI build logs until green",
		});
		expect(schedPrev).toContain("watch-ci");
		expect(schedPrev).toContain("every 5 min");
		expect(schedPrev).toContain("Poll CI build logs");

		const timerPrev = toolPreview("Schedule", {
			durationSeconds: 180,
			prompt: "Check deployment rollout",
		});
		expect(timerPrev).toContain("in 3m");
		expect(timerPrev).toContain("Check deployment rollout");
	});

	test("buildActivityStream keeps CronCreate and Schedule as standalone cards (not swallowed into Ran group)", () => {
		const stream = buildActivityStream([
			{
				id: "t1",
				kind: "tool",
				name: "CronCreate",
				preview: 'deploy-check · every 5 min · "Check health"',
				content: "Cron job installed and loaded.\nNext run: in 4m 12s",
				status: "complete",
				revision: 1,
			},
			{
				id: "t2",
				kind: "tool",
				name: "Schedule",
				preview: 'watch · in 2m · "Check build"',
				content: "Scheduled timer watch",
				status: "complete",
				revision: 1,
			},
		]);
		expect(stream).toHaveLength(2);
		expect(stream[0]!.name).toBe("CronCreate");
		expect(stream[1]!.name).toBe("Schedule");
	});

	test("renderTui3ScheduleStrip and renderScheduleStrip show countdown, clock, cadence, content, and /cron hint", () => {
		const tui3Lines = renderTui3ScheduleStrip(
			sampleItems,
			120,
			getTui3Theme("nocturne"),
			false,
		).map((l) => stripVTControlCharacters(l));
		expect(tui3Lines).toHaveLength(2);
		expect(tui3Lines[0]).toContain("cron");
		expect(tui3Lines[0]).toContain("every 5 min");
		expect(tui3Lines[0]).toContain("in 4m 12s @21:45");
		expect(tui3Lines[0]).toContain("deploy-check:");
		expect(tui3Lines[0]).toContain("Check Cloudflare Worker");
		expect(tui3Lines[1]).toContain("in 45s @21:41");
		expect(tui3Lines[1]).toContain("/cron");
		expect(isScheduleTriggerClick(tui3Lines[0]!, 10)).toBe(true);
		expect(isScheduleTriggerClick("  nocturne  ⏱ 2 crons  wire", 15)).toBe(true);

		const tui2Lines = renderScheduleStrip(
			sampleItems,
			120,
			getTheme("graphite"),
			false,
		).map((l) => stripVTControlCharacters(l));
		expect(tui2Lines).toHaveLength(2);
		expect(tui2Lines[0]).toContain("in 4m 12s @21:45");
		expect(tui2Lines[0]).toContain("deploy-check:");
		expect(tui2Lines[1]).toContain("/cron");
	});

	test("renderCronPanel renders full prompt content, exact timing, log path, and delete confirmation", () => {
		const panel: CronPanelView = {
			items: sampleItems,
			selected: 0,
			confirmCancel: "cron:deploy-check",
			statusNote: null,
		};
		const rendered = renderCronPanel(panel, 100, 24, getTheme("graphite"))
			.map((l) => stripVTControlCharacters(l))
			.join("\n");
		expect(rendered).toContain("Scheduled Crons & Timers (2)");
		expect(rendered).toContain("every 5 min (*/5 * * * *)");
		expect(rendered).toContain("in 4m 12s");
		expect(rendered).toContain("21:45:00");
		expect(rendered).toContain("Check Cloudflare Worker health endpoint and summarize any 5xx error spikes in Turkish.");
		expect(rendered).toContain("cron-com.nakata.cron.deploy-check.log");
		expect(rendered).toContain('Cancel/delete "deploy-check"?');
	});

	test("renderTui3View preserves exact viewport height with activeSchedules strip and cronPanel overlay", () => {
		const baseState: ViewState = {
			rows: [{ id: "u1", kind: "user", content: "watch deploy", status: "complete", revision: 1 }],
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: false,
			modelName: "test-model",
			cwd: homedir(),
			themeName: "nocturne",
			activeSchedules: sampleItems,
			activeScheduleBadge: "2 scheds · in 45s (build-watch)",
		};
		const withStrip = renderTui3View(baseState, { width: 120, height: 30, theme: getTheme("graphite") });
		expect(withStrip).toHaveLength(30);
		const stripPlain = withStrip.map((l) => stripVTControlCharacters(l)).join("\n");
		expect(stripPlain).toContain("deploy-check:");
		expect(stripPlain).toContain("in 4m 12s @21:45");

		const withPanel = renderTui3View(
			{
				...baseState,
				cronPanel: { items: sampleItems, selected: 0, confirmCancel: null, statusNote: null },
			},
			{ width: 120, height: 30, theme: getTheme("graphite") },
		);
		expect(withPanel).toHaveLength(30);
		const panelPlain = withPanel.map((l) => stripVTControlCharacters(l)).join("\n");
		expect(panelPlain).toContain("Scheduled Crons & Timers (2)");
		expect(panelPlain).toContain("Check Cloudflare Worker health endpoint");
	});

	test("overlay key handler and /cron command cancel a real live session schedule end-to-end", async () => {
		setScheduleFireListener(() => {});
		createSessionSchedule({
			id: "live-cron-a",
			durationSeconds: 120,
			prompt: "First check prompt",
		});
		createSessionSchedule({
			id: "live-cron-b",
			durationSeconds: 240,
			prompt: "Second check prompt",
		});

		const listRes = await cronCommand.execute(
			{ args: ["list"], raw: "/cron list" },
			{
				cwd: process.cwd(),
				sessionId: "s1",
				sessionPath: "/tmp/s1.jsonl",
				model: "m",
				settings: {},
				toolNames: [],
				commands: [],
			},
		);
		expect(listRes.isError).toBeFalsy();
		expect(listRes.content).toContain("live-cron-a");
		expect(listRes.content).toContain("First check prompt");
		expect(listRes.content).toContain("live-cron-b");

		const overlays = createOverlayStore({ requestRender: () => {} });
		overlays.cronPanel = { selected: 0, confirmCancel: null, statusNote: null };
		const handler = createOverlayKeyHandler({
			...overlays.accessors,
			runPanelModelTest: () => {},
			refreshPanelOllama: () => {},
			setInputText: () => {},
			setInputCursor: () => {},
			clearPasteChips: () => {},
			getInputHistory: () => [],
			runModelPickTest: () => {},
			handleQuestionAction: () => {},
			loadSessionDetail: () => {},
			diffViewerMax: () => 0,
			deleteSession: () => {},
			listSessions: () => [],
			getCwd: () => process.cwd(),
			spawnSync: (() => ({ status: 0 })) as unknown as typeof import("node:child_process").spawnSync,
			requestRender: () => {},
		});

		// Move selection down to live-cron-b, arm delete (d), confirm (y), then close (q).
		handler({ type: "overlay-key", key: "j" });
		expect(overlays.cronPanel?.selected).toBe(1);
		handler({ type: "overlay-key", key: "d" });
		expect(overlays.cronPanel?.confirmCancel).toBe("session:live-cron-b");
		handler({ type: "overlay-key", key: "y" });
		expect(overlays.cronPanel?.confirmCancel).toBeNull();
		expect(listSessionSchedules().map((s) => s.id)).toEqual(["live-cron-a"]);
		handler({ type: "overlay-key", key: "q" });
		expect(overlays.cronPanel).toBeNull();

		// Remove remaining schedule via /cron rm 1.
		const rmRes = await cronCommand.execute(
			{ args: ["rm", "1"], raw: "/cron rm 1" },
			{
				cwd: process.cwd(),
				sessionId: "s1",
				sessionPath: "/tmp/s1.jsonl",
				model: "m",
				settings: {},
				toolNames: [],
				commands: [],
			},
		);
		expect(rmRes.isError).toBeFalsy();
		expect(listSessionSchedules()).toHaveLength(0);
	});
});
