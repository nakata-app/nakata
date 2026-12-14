import { describe, expect, test } from "bun:test";
import {
	type ComposerEditState,
	killToEnd,
	killToStart,
	killWordBefore,
	motionRange,
	pushUndo,
	vimMotion,
	vimRedo,
	vimUndo,
	yank,
} from "./vim.ts";

const fresh = (): ComposerEditState => ({
	vimMode: "normal",
	vimOperator: null,
	undoStack: [],
	redoStack: [],
	killRing: null,
});

describe("vimMotion", () => {
	test("h/l clamp to bounds", () => {
		const s = fresh();
		expect(vimMotion(s, "abc", 0, "h")).toEqual({
			text: "abc",
			cursor: 0,
			state: s,
		});
		expect(vimMotion(s, "abc", 3, "l")!.cursor).toBe(3);
		expect(vimMotion(s, "abc", 0, "l")!.cursor).toBe(1);
	});

	test("h/l never land inside a Unicode grapheme", () => {
		const s = fresh();
		const family = "👨‍👩‍👧‍👦";
		const text = `a${family}b`;
		const afterFamily = 1 + family.length;
		expect(vimMotion(s, text, 1, "l")!.cursor).toBe(afterFamily);
		expect(vimMotion(s, text, afterFamily, "h")!.cursor).toBe(1);
	});

	test("0 and $ jump to bounds", () => {
		const s = fresh();
		expect(vimMotion(s, "hello", 2, "0")!.cursor).toBe(0);
		expect(vimMotion(s, "hello", 2, "$")!.cursor).toBe(5);
	});

	test("w/b walk words", () => {
		const s = fresh();
		expect(vimMotion(s, "foo bar", 0, "w")!.cursor).toBe(4);
		expect(vimMotion(s, "foo bar", 4, "b")!.cursor).toBe(0);
	});

	test("word motions preserve grapheme boundaries around emoji", () => {
		const s = fresh();
		const family = "👨‍👩‍👧‍👦";
		const text = `${family} next`;
		expect(vimMotion(s, text, 0, "w")!.cursor).toBe(family.length + 1);
		expect(vimMotion(s, text, family.length + 1, "b")!.cursor).toBe(0);
	});

	test("operator d+w deletes the word and pushes undo", () => {
		const s: ComposerEditState = { ...fresh(), vimOperator: "d" };
		const r = vimMotion(s, "foo bar", 0, "w")!;
		expect(r.text).toBe("bar");
		expect(r.cursor).toBe(0);
		expect(r.state.vimOperator).toBeNull();
		expect(r.state.undoStack).toHaveLength(1);
	});

	test("operator ranges never split emoji graphemes", () => {
		const family = "👨‍👩‍👧‍👦";
		const s: ComposerEditState = { ...fresh(), vimOperator: "d" };
		const r = vimMotion(s, `${family} next`, 0, "w")!;
		expect(r.text).toBe("next");
		expect(r.text).not.toContain("�");
	});

	test("unsupported motion returns null and clears nothing", () => {
		const s = fresh();
		expect(vimMotion(s, "x", 0, "z")).toBeNull();
	});

	test("operator with unsupported motion clears operator without edit", () => {
		const s: ComposerEditState = { ...fresh(), vimOperator: "d" };
		const r = vimMotion(s, "abc", 0, "h")!;
		expect(r.text).toBe("abc");
		expect(r.state.vimOperator).toBeNull();
		expect(r.state.undoStack).toHaveLength(0);
	});
});

describe("undo/redo", () => {
	test("pushUndo caps at limit", () => {
		let stack: Array<{ value: string; cursor: number }> = [];
		for (let i = 0; i < 250; i++) stack = pushUndo(stack, `v${i}`, i, 200);
		expect(stack).toHaveLength(200);
		expect(stack[0]!.value).toBe("v50");
	});

	test("vimUndo restores and pushes redo", () => {
		let s = fresh();
		s = { ...s, undoStack: pushUndo(s.undoStack, "first", 0) };
		const r = vimUndo(s, "second", 3)!;
		expect(r.text).toBe("first");
		expect(r.cursor).toBe(0);
		expect(r.state.redoStack).toEqual([{ value: "second", cursor: 3 }]);
		expect(r.state.undoStack).toHaveLength(0);
	});

	test("vimUndo on empty stack returns null", () => {
		expect(vimUndo(fresh(), "x", 0)).toBeNull();
	});

	test("vimRedo round-trips vimUndo", () => {
		let s = fresh();
		s = { ...s, undoStack: pushUndo(s.undoStack, "a", 0) };
		const undone = vimUndo(s, "b", 1)!;
		const redone = vimRedo(undone.state, undone.text, undone.cursor)!;
		expect(redone.text).toBe("b");
		expect(redone.cursor).toBe(1);
		expect(redone.state.undoStack).toHaveLength(1);
	});
});

describe("kill ring", () => {
	test("killWordBefore drops trailing whitespace then the word", () => {
		const r = killWordBefore("hello world  ", 13);
		expect(r.killed).toBe("world  ");
		expect(r.text).toBe("hello ");
		expect(r.cursor).toBe(6);
	});

	test("kill helpers snap an accidental mid-grapheme cursor before slicing", () => {
		const text = "a😀b";
		const insideEmoji = 2;
		expect(killToStart(text, insideEmoji)).toEqual({ text: "😀b", cursor: 0, killed: "a" });
		expect(killToEnd(text, insideEmoji)).toEqual({ text: "a", cursor: 1, killed: "😀b" });
	});

	test("killToStart / killToEnd", () => {
		expect(killToStart("abcdef", 3)).toEqual({ text: "def", cursor: 0, killed: "abc" });
		expect(killToEnd("abcdef", 3)).toEqual({ text: "abc", cursor: 3, killed: "def" });
	});

	test("yank inserts the kill ring", () => {
		const r = yank("abcd", 2, "XY")!;
		expect(r.text).toBe("abXYcd");
		expect(r.cursor).toBe(4);
		expect(yank("abcd", 2, null)).toBeNull();
	});
});

describe("motionRange", () => {
	test("e is end-inclusive", () => {
		expect(motionRange("foo bar", 0, "e")).toEqual({ from: 0, to: 3 });
	});
});