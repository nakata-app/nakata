import { describe, expect, test } from "bun:test";
import type { ParsedKey } from "../termio/parse-keypress.ts";
import { applyKey } from "./board-tui.ts";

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
