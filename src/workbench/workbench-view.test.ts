import { describe, expect, test } from "bun:test";
import { workbenchLines, type WorkbenchViewState } from "./workbench-view.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function state(over: Partial<WorkbenchViewState> = {}): WorkbenchViewState {
	return {
		sessions: [{ id: "a", title: "workbench", updatedAt: 1, state: "open-record", turns: 3, changedFiles: 2 }],
		sessionFocus: 0,
		chatTitle: "workbench",
		chatMessages: [{ role: "user", text: "hello" }],
		changes: [{ path: "src/x.ts", status: "M", tracked: true }],
		fileFocus: 0,
		diff: { path: "src/x.ts", content: "@@ -1 +1 @@\n-a\n+b", truncated: false },
		focus: "chat",
		width: 120,
		height: 24,
		...over,
	};
}

describe("workbenchLines (3-column layout)", () => {
	test("shows all three columns on the same rows", () => {
		const joined = workbenchLines(state()).map(strip).join("\n");
		expect(joined).toContain("sessions"); // left
		expect(joined).toContain("chat"); // middle
		expect(joined).toContain("files"); // right
		expect(joined).toContain("workbench"); // session/chat title
		expect(joined).toContain("src/x.ts"); // files column
	});

	test("every row is exactly the requested width (columns + rules aligned)", () => {
		const lines = workbenchLines(state({ width: 100 }));
		for (const line of lines) {
			expect(ansiVisibleWidth(line)).toBe(100);
		}
	});

	test("a single row contains content from left, middle AND right", () => {
		// The header row should carry all three panel headers side by side.
		const lines = workbenchLines(state()).map(strip);
		const headerRow = lines.find((l) => l.includes("sessions") && l.includes("chat") && l.includes("files"));
		expect(headerRow).toBeDefined();
	});

	test("focused column highlights its divider (different from unfocused)", () => {
		// Compare the WHOLE frame: changing focus recolours a divider, so the raw
		// (with-escape) output must differ somewhere even if a given row's divider
		// region is blank.
		const focused = workbenchLines(state({ focus: "chat" })).join("\n");
		const other = workbenchLines(state({ focus: "files" })).join("\n");
		expect(focused).not.toBe(other);
	});
});
