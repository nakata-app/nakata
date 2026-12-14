import { describe, expect, test } from "bun:test";
import { sessionsLines, type SessionsViewState } from "./sessions-view.ts";
import type { WorkbenchSession } from "./snapshot.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function state(sessions: WorkbenchSession[], over: Partial<SessionsViewState> = {}): SessionsViewState {
	return { sessions, focus: 0, width: 60, height: 24, ...over };
}

function sample(): WorkbenchSession[] {
	return [
		{ id: "a", title: "workbench", updatedAt: 2, state: "open-record", turns: 5, changedFiles: 3 },
		{ id: "b", title: "ts-sandbox", updatedAt: 1, state: "closed", turns: 2, changedFiles: 0 },
	];
}

describe("sessionsLines", () => {
	test("lists each session with title and status", () => {
		const out = sessionsLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("sessions");
		expect(out).toContain("workbench");
		expect(out).toContain("ts-sandbox");
		expect(out).toContain("running"); // open session
		expect(out).toContain("idle"); // closed session
	});

	test("shows turns and changed-file counts", () => {
		const out = sessionsLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("5 turns");
		expect(out).toContain("3 changed");
	});

	test("empty state prompts to start a session", () => {
		const out = sessionsLines(state([])).map(strip).join("\n");
		expect(out).toContain("no sessions");
	});

	test("focused session gets the caret", () => {
		const out = sessionsLines(state(sample(), { focus: 1 })).map(strip);
		const line = out.find((l) => l.includes("ts-sandbox"));
		expect(line).toContain("›");
	});

	test("footer counts total and running sessions", () => {
		const out = sessionsLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("2 sessions");
		expect(out).toContain("1 running");
	});

	test("every line fits the visible width", () => {
		const out = sessionsLines(state(sample(), { width: 44 }));
		for (const line of out) expect(ansiVisibleWidth(line)).toBeLessThanOrEqual(44);
	});
});
