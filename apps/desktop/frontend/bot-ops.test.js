import { describe, expect, test } from "bun:test";
import { approvalBadge, boardRows, botHandoffDraft, cronProblem, describeCron, fileRows, formatDuration, liveText, nextRun, relativeTime, routinesFromRows, runLine } from "./bot-ops.js";

const NOW = Date.parse("2026-10-30T03:00:00Z");

describe("bot plans", () => {
	test("cron is checked with the CLI's grammar and read as words", () => {
		expect(cronProblem("*/15 9-17 * * 1-5")).toBeNull();
		expect(cronProblem("0 9 * *")).toContain("5 fields");
		expect(cronProblem("0 24 * * *")).toBe("bad hour: 24");
		expect(describeCron("0 9 * * *")).toBe("daily 09:00");
		expect(describeCron("30 8 * * 1-5")).toBe("weekdays 08:30");
		expect(describeCron("*/15 * * * *")).toBe("every 15 min");
		expect(describeCron("0 10 * * 1")).toBe("Mon 10:00");
		expect(describeCron("nonsense")).toBe("nonsense");
	});

	test("editor rows become routines; blank rows drop, bad rows say which", () => {
		const { routines } = routinesFromRows([
			{ cron: "0 9 * * *", task: "Morning brief", catchup: "skip" },
			{ cron: "", task: "" },
			{ id: "keep", cron: "0 * * * *", task: "check", enabled: false },
			{ cron: "0 18 * * 5", task: "Morning brief" },
		]);
		expect(routines).toEqual([
			{ id: "morning-brief", cron: "0 9 * * *", task: "Morning brief", catchup: "skip", enabled: true },
			{ id: "keep", cron: "0 * * * *", task: "check", catchup: "once", enabled: false },
			{ id: "morning-brief-2", cron: "0 18 * * 5", task: "Morning brief", catchup: "once", enabled: true },
		]);
		expect(routinesFromRows([{ cron: "0 9 * * *", task: "" }]).error).toBe("Routine 1: what should it do?");
		expect(routinesFromRows([{ cron: "x", task: "t" }]).error).toContain("Routine 1");
	});

	test("the next planned time is the earliest across routines", () => {
		expect(nextRun({ next: [{ next: "2026-10-31T06:00:00Z" }, { next: null }, { next: "2026-10-30T09:00:00Z" }] })).toBe("2026-10-30T09:00:00Z");
		expect(nextRun({ next: [] })).toBeNull();
	});
});

describe("run history", () => {
	test("a history row says when, who, how big and how it ended", () => {
		const row = runLine({ status: "ok", trigger: "schedule", routine: "brief", startedAt: "2026-10-30T02:50:00Z", tools: [{}, {}], durationMs: 20_869, result: "Pushed  notes\nto origin" }, NOW);
		expect(row.status.label).toBe("Done");
		expect(row.meta).toBe("10 min ago · on schedule · brief · 2 tools · 21s");
		expect(row.outcome).toBe("Pushed notes to origin");
		expect(runLine({ status: "missed", trigger: "schedule", startedAt: "2026-10-29T03:00:00Z", error: "2 scheduled runs missed" }, NOW).status.label).toBe("Missed");
		expect(runLine({ status: "weird", startedAt: "" }, NOW).status.icon).toBe("?");
	});

	test("files are shown relative to the bot's folder, writes first", () => {
		const run = { cwd: "/w/bot", files: [{ path: "/w/bot/a.md", mode: "read" }, { path: "/etc/hosts", mode: "read" }, { path: "/w/bot/out/b.md", mode: "write" }] };
		expect(fileRows(run)).toEqual([{ mode: "write", path: "out/b.md" }, { mode: "read", path: "a.md" }, { mode: "read", path: "/etc/hosts" }]);
	});

	test("durations, relative times, badge and live text", () => {
		expect(formatDuration(850)).toBe("850 ms");
		expect(formatDuration(65_000)).toBe("1m 05s");
		expect(formatDuration(3_725_000)).toBe("1h 02m");
		expect(relativeTime("2026-10-30T02:59:50Z", NOW)).toBe("just now");
		expect(relativeTime("2026-10-30T06:00:00Z", NOW)).toBe("in 3 h");
		expect(approvalBadge(0)).toBe("");
		expect(approvalBadge(12)).toBe("9+");
		expect(liveText([{ type: "text", content: "Looking" }, { type: "tool_call" }, { type: "text", content: "Done. " }, { type: "text", content: "DONE" }])).toBe("Done.");
	});
});

describe("bot board", () => {
	test("rows read newest first with route, kind, task status and one line of text", () => {
		const rows = boardRows([
			{ id: "m1", from: "planner", to: "writer", kind: "task", text: "Write a\npoem", at: "2026-10-30T02:55:00Z", status: "done" },
			{ id: "m2", from: "writer", to: "planner", kind: "reply", text: "Golden leaves", at: "2026-10-30T02:56:00Z" },
		], NOW);
		expect(rows.map((r) => [r.id, r.route, r.kind, r.status, r.text])).toEqual([
			["m2", "writer → planner", "reply", "", "Golden leaves"],
			["m1", "planner → writer", "task", "done", "Write a poem"],
		]);
		expect(boardRows([], NOW)).toEqual([]);
	});
});


describe("bot takeover handoff", () => {
	test("draft carries original goal, cwd, steps and files without automatically executing", () => {
		const draft = botHandoffDraft({ name: "Researcher" }, {
			id: "run-1", status: "cancelled", cwd: "/work/research",
			message: "Evaluate the dataset", tools: [{ name: "Read", summary: "loaded config" }],
			files: [{ mode: "write", path: "/work/research/results.csv" }],
		}, [{ type: "text", content: "Partial findings" }]);
		expect(draft).toContain("NEW chat session");
		expect(draft).toContain("Evaluate the dataset");
		expect(draft).toContain("/work/research");
		expect(draft).toContain("results.csv");
		expect(draft).toContain("loaded config");
		expect(draft).toContain("Partial findings");
	});
	test("large hostile output is bounded and optional fields are safe", () => {
		const draft = botHandoffDraft({}, { id: "r1", result: "x".repeat(50000) });
		expect(draft.length).toBeLessThanOrEqual(8000);
		expect(draft).toContain("First inspect the current files");
	});
});
