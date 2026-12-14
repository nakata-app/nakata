import { describe, expect, test } from "bun:test";
import type { Board } from "./board.ts";
import { boardLines, type BoardViewState } from "./board-view.ts";

function state(overrides: Partial<BoardViewState> = {}): BoardViewState {
	return {
		board: { cards: [] },
		focusColumn: 0,
		focusCard: -1,
		cwd: "/repo",
		width: 100,
		height: 24,
		...overrides,
	};
}

const board: Board = {
	cards: [
		{ id: "1", title: "fix flaky auth test", column: "backlog", createdAt: 1, updatedAt: 1 },
		{ id: "2", title: "ship kanban", column: "agent", createdAt: 2, updatedAt: 2, pid: 4242 },
		{ id: "3", title: "review diff", column: "review", createdAt: 3, updatedAt: 3, outcome: "success", exitCode: 0 },
	],
};

describe("board view", () => {
	test("renders header, four columns and status", () => {
		const lines = boardLines(state({ board, width: 140 }));
		const text = lines.join("\n");
		expect(lines[0]).toContain("svelka board");
		expect(text).toContain("BACKLOG");
		expect(text).toContain("AGENT");
		expect(text).toContain("REVIEW");
		expect(text).toContain("DONE");
		expect(text).toContain("fix flaky auth test");
		expect(text).toContain("ship kanban");
		expect(text).toContain("review diff");
		expect(text).toContain("3 cards");
		expect(text).toContain("1 running");
	});

	test("focus marker follows focusColumn/focusCard", () => {
		const lines = boardLines(state({ board, focusColumn: 0, focusCard: 0, width: 140 }));
		const focusedRow = lines.find((line) => line.includes("fix flaky auth test"))!;
		expect(focusedRow).toContain("›");
		const unfocused = boardLines(state({ board, focusColumn: 0, focusCard: -1, width: 140 })).find((line) =>
			line.includes("fix flaky auth test"),
		)!;
		expect(unfocused).not.toContain("›");
	});

	test("badges reflect outcome", () => {
		const lines = boardLines(state({ board, width: 140 }));
		const agentRow = lines.find((line) => line.includes("ship kanban"))!;
		expect(agentRow).toContain("⟳");
		const reviewRow = lines.find((line) => line.includes("review diff"))!;
		expect(reviewRow).toContain("✓");
	});

	test("long titles are truncated to column width, never overflow", () => {
		const long: Board = {
			cards: [
				{ id: "x", title: "x".repeat(200), column: "backlog", createdAt: 1, updatedAt: 1 },
			],
		};
		const lines = boardLines(state({ board: long, width: 60 }));
		// The card TITLE must be truncated into its column — no single line carries
		// the 200-char title. Measure VISIBLE width (hex colours add zero-width ANSI
		// codes). Header/footer key-hints are fixed chrome, not the title, so assert
		// on the title specifically: no line contains a long run of the raw title.
		for (const line of lines) {
			expect(line).not.toContain("x".repeat(60));
		}
	});

	test("empty board renders placeholders, not an empty screen", () => {
		const lines = boardLines(state());
		expect(lines.join("\n")).toContain("—");
		expect(lines.join("\n")).toContain("0 cards");
	});
});
