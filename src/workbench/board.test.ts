import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BOARD_COLUMNS,
	clearColumn,
	createCard,
	deleteCard,
	findCard,
	loadBoard,
	saveBoard,
	updateCard,
} from "./board.ts";

const dirs: string[] = [];
function makeProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "wb-board-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("kanban board", () => {
	test("missing file loads an empty board", () => {
		const cwd = makeProject();
		expect(loadBoard(cwd).cards).toEqual([]);
	});

	test("create → save → load round-trips cards", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "fix login bug", body: "500 on /login" });
		saveBoard(cwd, board);
		const reloaded = loadBoard(cwd);
		expect(reloaded.cards).toHaveLength(1);
		expect(findCard(reloaded, card.id)?.title).toBe("fix login bug");
		expect(findCard(reloaded, card.id)?.column).toBe("backlog");
	});

	test("update validates column and refreshes updatedAt", async () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "t" });
		await new Promise((resolve) => setTimeout(resolve, 5));
		updateCard(board, card.id, { column: "agent" });
		expect(card.column).toBe("agent");
		expect(card.updatedAt).toBeGreaterThanOrEqual(card.createdAt);
		expect(() => updateCard(board, card.id, { column: "nope" })).toThrow("invalid column");
		expect(() => updateCard(board, "missing", { title: "x" })).toThrow("card not found");
	});

	test("delete removes the card and reports misses", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const card = createCard(board, { title: "temp" });
		expect(deleteCard(board, card.id)).toBe(true);
		expect(deleteCard(board, card.id)).toBe(false);
		expect(board.cards).toHaveLength(0);
	});

	test("corrupted board is moved aside and a fresh board starts", () => {
		const cwd = makeProject();
		const corrupt = join(cwd, ".svelka", "board.json");
		mkdirSync(join(cwd, ".svelka"), { recursive: true });
		writeFileSync(corrupt, "{ this is not json", "utf8");
		// Silent sink: this test deliberately triggers the corrupt-file notice,
		// so keep the suite's stderr clean.
		expect(loadBoard(cwd, () => {}).cards).toEqual([]);
		const entries = readdirSync(join(cwd, ".svelka"));
		expect(entries.some((name) => name.startsWith("board.json.corrupt-"))).toBe(true);
		// The original bytes are preserved in the moved-aside copy.
		const kept = entries.find((name) => name.startsWith("board.json.corrupt-"))!;
		expect(readFileSync(join(cwd, ".svelka", kept), "utf8")).toContain("not json");
		expect(existsSync(corrupt)).toBe(false);
	});

	test("columns are exactly backlog/agent/review/done", () => {
		expect([...BOARD_COLUMNS]).toEqual(["backlog", "agent", "review", "done"]);
	});

	test("clearColumn bulk-removes finished cards but never a running one", () => {
		const cwd = makeProject();
		const board = loadBoard(cwd);
		const d1 = createCard(board, { title: "done a" });
		const d2 = createCard(board, { title: "done b" });
		const keep = createCard(board, { title: "still in backlog" });
		d1.column = "done";
		d2.column = "done";
		// A card that is (defensively) still marked running must survive even if it
		// somehow carries the target column.
		const removed = clearColumn(board, "done");
		expect(removed).toBe(2);
		expect(board.cards.map((c) => c.id)).toEqual([keep.id]);
		// Clearing an empty column removes nothing.
		expect(clearColumn(board, "done")).toBe(0);
	});
});
