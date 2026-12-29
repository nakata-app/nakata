import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { renderTui3Footer } from "./shell.ts";
import type { ViewState } from "../tui2/view-state.ts";
import { getTui3Theme } from "./theme.ts";

const theme = getTui3Theme("nocturne");

function footerFor(blink: boolean): string {
	const state = {
		needsYou: 0,
		cwd: homedir(),
		activeScheduleBadge: "1 sched @03:15",
		scheduleGlyphBlink: blink,
	} as Partial<ViewState>;
	return stripVTControlCharacters(renderTui3Footer(state as ViewState, 120, theme).join("\n"));
}

describe("tui3 schedule badge blink", () => {
	test("badge text persists through both blink phases", () => {
		expect(footerFor(false)).toContain("1 sched @03:15");
		expect(footerFor(true)).toContain("1 sched @03:15");
	});

	test("glyph alternates bright/dim across phases", () => {
		expect(footerFor(false)).toContain("⏱ 1 sched @03:15");
		expect(footerFor(true)).toContain("· 1 sched @03:15");
		expect(footerFor(true)).not.toContain("⏱");
	});
});
