import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { getTheme } from "./shared/theme.ts";
import type { ViewState } from "./view-state.ts";
import { renderStatusBar } from "./view-surfaces.ts";

const theme = getTheme("graphite");

function stripAnsi(s: string): string {
	return s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");
}

function barFor(blink: boolean): string {
	const state = {
		busy: false,
		modelName: "gpt-5",
		cwd: homedir(),
		activeScheduleBadge: "1 sched @03:15",
		scheduleGlyphBlink: blink,
	} as Pick<ViewState, "modelName"> & Partial<ViewState>;
	const lines = renderStatusBar(state, 140, theme);
	return stripAnsi(lines.join("\n"));
}

describe("schedule badge blink", () => {
	test("badge text stays visible in both blink phases (no information loss)", () => {
		for (const blink of [false, true]) {
			expect(barFor(blink)).toContain("1 sched @03:15");
		}
	});

	test("glyph alternates between bright ⏱ and dim · marker across phases", () => {
		const on = barFor(false);
		const off = barFor(true);
		expect(on).toContain("⏱ 1 sched @03:15");
		expect(off).toContain("· 1 sched @03:15");
		expect(off).not.toContain("⏱");
	});
});
