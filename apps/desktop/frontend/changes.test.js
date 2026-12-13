import { expect, test } from "bun:test";
import { changedLineSet } from "./changes.js";

test("identical content has no changed lines", () => {
	expect(changedLineSet("a\nb\n", "a\nb\n").size).toBe(0);
});

test("an edited and an inserted line are marked by 0-based index", () => {
	const marks = changedLineSet("a\nB\nnew\nc", "a\nb\nc");
	expect([...marks].sort()).toEqual([1, 2]);
});

test("deleting a line marks nothing (no surviving line is new)", () => {
	expect(changedLineSet("a\nc", "a\nb\nc").size).toBe(0);
});

test("a pure reorder is a known undercount, not a crash", () => {
	expect(changedLineSet("b\na", "a\nb").size).toBe(0);
});

test("a brand-new file marks every non-empty-in-saved line", () => {
	expect([...changedLineSet("x\ny", "")].sort()).toEqual([0, 1]);
});
