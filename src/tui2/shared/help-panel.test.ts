import { describe, expect, test } from "bun:test";
import {
	buildHelpPanelData,
	computeHelpWindow,
	HELP_TAB_COUNT,
} from "./help-panel.ts";

describe("buildHelpPanelData", () => {
	const commands = [
		{ name: "help", description: ".", source: "builtin" as const },
		{ name: "model", description: ".", source: "builtin" as const },
		{ name: "effort", description: ".", source: "builtin" as const },
		{ name: "theme", description: ".", source: "builtin" as const },
		{ name: "clear", description: ".", source: "builtin" as const },
		{ name: "status", description: ".", source: "builtin" as const },
		{ name: "doctor", description: ".", source: "builtin" as const },
		{ name: "mycmd", description: ".", source: "user" as const },
	];

	test("groups General, Commands, and Custom commands", () => {
		const data = buildHelpPanelData(commands);
		expect(data.sections.map((s) => s.id)).toEqual([
			"general",
			"commands",
			"custom",
		]);
		const names = (id: string) =>
			data.sections
				.find((s) => s.id === id)!
				.commands.map((c) => c.name);

		expect(names("general")).toEqual(["clear", "effort", "help", "model", "theme"]);
		expect(names("commands")).toEqual(["doctor", "status"]);
		expect(names("custom")).toEqual(["mycmd"]);
	});

	test("labels ui as picker/panel/direct from the shared sets", () => {
		const ui = new Map(
			buildHelpPanelData(commands)
				.sections.flatMap((s) => s.commands)
				.map((c) => [c.name, c.ui]),
		);
		expect(ui.get("model")).toBe("picker");
		expect(ui.get("status")).toBe("panel");
		expect(ui.get("doctor")).toBe("direct");
	});

	test("shares the same intro and shortcut copy as the CLI output", () => {
		const data = buildHelpPanelData(commands);
		expect(data.intro.length).toBeGreaterThan(0);
		expect(data.shortcuts.length).toBeGreaterThan(0);
	});
});

describe("computeHelpWindow", () => {
	test("empty list is a no-op window", () => {
		expect(computeHelpWindow(24, 0, 0)).toEqual({ start: 0, end: 0 });
	});

	test("short list shows everything and clamps overscroll", () => {
		const w = computeHelpWindow(24, 12, 999);
		expect(w.start).toBe(0);
		expect(w.end).toBe(12);
	});

	test("centres the selection within a page when scrolled deep", () => {
		// visible = rows - 12 = 12 for a 24-row terminal.
		const w = computeHelpWindow(24, 50, 30);
		expect(w.start).toBeGreaterThan(0);
		expect(w.end - w.start).toBeLessThanOrEqual(12);
		expect(w.start).toBeLessThanOrEqual(30);
		expect(w.end).toBeGreaterThan(30);
	});

	test("falls back to 24 rows when terminal height is unknown", () => {
		const w = computeHelpWindow(undefined, 80, 60);
		expect(w.end - w.start).toBeLessThanOrEqual(12);
		expect(w.end).toBeGreaterThan(60);
	});
});

describe("HELP_TAB_COUNT", () => {
	test("matches Help plus the three sections", () => {
		expect(HELP_TAB_COUNT).toBe(4);
	});
});