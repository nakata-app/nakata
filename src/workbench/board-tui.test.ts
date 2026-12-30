import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedKey } from "../termio/parse-keypress.ts";
import { boardPath, loadBoard, saveBoard } from "./board.ts";
import { applyKey, pollBoardUpdate } from "./board-tui.ts";

function key(name: string | undefined, extra: Partial<ParsedKey> = {}): ParsedKey {
	return {
		kind: "key",
		fn: Boolean(extra.fn),
		name,
		ctrl: extra.ctrl ?? false,
		meta: false,
		shift: false,
		option: false,
		super: false,
		sequence: undefined,
		raw: undefined,
		isPasted: false,
	};
}

describe("applyKey", () => {
	test("quit on q and Ctrl+C", () => {
		const s = { board: { cards: [] }, focusColumn: 0, focusCard: -1 };
		expect(applyKey(s, key("q")).action).toBe("quit");
		expect(applyKey(s, key("c", { ctrl: true })).action).toBe("quit");
		expect(applyKey(s, key("x")).action).toBe("none");
	});

	test("navigation clamps at column and card bounds", () => {
		const s = {
			board: {
				cards: [
					{ id: "1", title: "a", column: "backlog" as const, createdAt: 1, updatedAt: 1 },
					{ id: "2", title: "b", column: "backlog" as const, createdAt: 2, updatedAt: 2 },
				],
			},
			focusColumn: 0,
			focusCard: -1,
		};
		applyKey(s, key("down"));
		expect(s.focusCard).toBe(0);
		applyKey(s, key("down"));
		applyKey(s, key("down"));
		expect(s.focusCard).toBe(1);
		applyKey(s, key("left"));
		expect(s.focusColumn).toBe(0);
		expect(s.focusCard).toBe(-1);
		applyKey(s, key("right"));
		applyKey(s, key("right"));
		applyKey(s, key("right"));
		applyKey(s, key("right"));
		expect(s.focusColumn).toBe(3);
	});

	test("delegate requires a selected card and returns its id", () => {
		const empty = { board: { cards: [] }, focusColumn: 0, focusCard: -1 };
		expect(applyKey(empty, key("return")).action).toBe("none");
		const withCards = {
			board: {
				cards: [{ id: "42", title: "t", column: "backlog" as const, createdAt: 1, updatedAt: 1 }],
			},
			focusColumn: 0,
			focusCard: -1,
		};
		expect(applyKey(withCards, key("return")).action).toBe("none"); // nothing focused yet
		withCards.focusCard = 0;
		const result = applyKey(withCards, key("d"));
		expect(result.action).toBe("delegate");
		expect(result.cardId).toBe("42");
	});
});

describe("pollBoardUpdate", () => {
	test("skips disk reload when mtimeMs+size unchanged and reloads when board.json changes", () => {
		const dir = mkdtempSync(join(tmpdir(), "board-poll-"));
		try {
			// Missing board.json initially
			const state = { board: loadBoard(dir), focusColumn: 0, focusCard: -1 };
			const r0 = pollBoardUpdate(dir, state, null);
			expect(r0.changed).toBe(false);
			expect(r0.stamp).toBe("missing");

			// Second tick with missing file stays unchanged
			const r1 = pollBoardUpdate(dir, state, r0.stamp);
			expect(r1.changed).toBe(false);
			expect(r1.stamp).toBe("missing");

			// Create board.json on disk -> poll detects change
			saveBoard(dir, {
				cards: [{ id: "c1", title: "first", column: "backlog", createdAt: 1, updatedAt: 1 }],
			});
			const r2 = pollBoardUpdate(dir, state, r1.stamp);
			expect(r2.changed).toBe(true);
			expect(state.board.cards).toHaveLength(1);

			// Corrupt or untouched same stamp skips reload (even if content wasn't re-read)
			const r3 = pollBoardUpdate(dir, state, r2.stamp);
			expect(r3.changed).toBe(false);

			// External write changing file size/mtime triggers reload
			writeFileSync(
				boardPath(dir),
				JSON.stringify({
					cards: [
						{ id: "c1", title: "first", column: "done", createdAt: 1, updatedAt: 2 },
					],
				}),
			);
			const r4 = pollBoardUpdate(dir, state, r3.stamp);
			expect(r4.changed).toBe(true);
			expect(state.board.cards[0]?.column).toBe("done");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
