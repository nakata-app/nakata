import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "./ansi-compose.ts";
import { getTui3Theme } from "./theme.ts";
import { renderTui3FleetGroup } from "./tool-cards.ts";

describe("renderTui3FleetGroup workflow card", () => {
	test("renders TUI3-native rail card with phase badge, single-line sanitized activity, and aligned columns", () => {
		const theme = getTui3Theme("aurora");
		const width = 84;
		const lines = renderTui3FleetGroup(
			{
				id: "wf-1",
				source: "workflow",
				label: "🧩 workflow",
				workers: [
					{
						index: 0,
						workerType: "server-core",
						task: "READ-ONLY investigation. Repo: /Users/macmini/Projects/Database",
						phase: "done",
						elapsedMs: 4200,
						tokens: { input: 2000, output: 1100 },
						summary: "Found 6 state stores in worker.js",
						activityLog: ["[MAP] server-core", "reading file"],
					},
					{
						index: 1,
						workerType: "wiring-tests",
						task: "READ-ONLY investigation. Repo: /Users/macmini/Projects/Database",
						phase: "running",
						elapsedMs: 14_100,
						activity: "globbing\n**/*mnemonic*",
						activityLog: ["[MAP] wiring-tests", "globbing **/worker.js"],
					},
				],
			},
			width,
			theme,
			null,
			180,
		);
		const plain = lines.map(stripVTControlCharacters);
		const joined = plain.join("\n");
		expect(joined).toContain("✦ Workflow · MAP");
		expect(joined).toContain("1/2");
		expect(joined).toContain("├─ ✓ server-core");
		expect(joined).toContain("└─");
		expect(joined).toContain("wiring-tests");
		expect(joined).toContain("globbing **/*mnemonic*");
		// No raw emojis, no raw prompt boilerplate, and no broken col-0 wrap
		expect(joined).not.toContain("🧩");
		expect(joined).not.toContain("⚡");
		expect(joined).not.toContain("READ-ONLY investigation");
		for (const l of plain) {
			expect(visibleWidth(l)).toBeLessThanOrEqual(width);
			expect(l.startsWith("**/*mnemonic*")).toBe(false);
		}
	});

	test("focused worker opens inline tail drawer without exceeding width", () => {
		const theme = getTui3Theme("aurora");
		const width = 64;
		const lines = renderTui3FleetGroup(
			{
				id: "wf-2",
				source: "workflow",
				label: "🧩 workflow",
				workers: [
					{
						index: 0,
						workerType: "wiring-tests",
						task: "check tests",
						phase: "running",
						activity: "reading worker.js",
						outputTail: "line one\nline two\n" + "x".repeat(120),
					},
				],
			},
			width,
			theme,
			0,
			90,
		);
		const plain = lines.map(stripVTControlCharacters);
		const joined = plain.join("\n");
		expect(joined).toContain("◀");
		expect(joined).toContain("line one");
		expect(joined).toContain("line two");
		for (const l of plain) {
			expect(visibleWidth(l)).toBeLessThanOrEqual(width);
		}
	});
});
