import { expect, test } from "bun:test";
import {
	buildHunks,
	diffLines,
	diffSummary,
	splitLines,
	unifiedDiff,
	unifiedDiffWithSummary,
} from "./diff.js";

test("splitLines keeps a trailing slot for a final newline", () => {
	expect(splitLines("")).toEqual([]);
	expect(splitLines("a")).toEqual(["a"]);
	expect(splitLines("a\nb")).toEqual(["a", "b"]);
	expect(splitLines("a\n")).toEqual(["a", ""]);
});

test("diffLines emits equal for identical texts", () => {
	const ops = diffLines(["a", "b"], ["a", "b"]);
	expect(ops).toEqual([
		{ type: "equal", line: "a" },
		{ type: "equal", line: "b" },
	]);
});

test("diffLines emits remove then add for a changed line", () => {
	const ops = diffLines(["a", "old", "c"], ["a", "new", "c"]);
	expect(ops).toEqual([
		{ type: "equal", line: "a" },
		{ type: "remove", line: "old" },
		{ type: "add", line: "new" },
		{ type: "equal", line: "c" },
	]);
});

test("diffLines handles pure insertion and deletion", () => {
	expect(diffLines([], ["x"])).toEqual([{ type: "add", line: "x" }]);
	expect(diffLines(["x"], [])).toEqual([{ type: "remove", line: "x" }]);
});

test("buildHunks returns empty for identical inputs", () => {
	expect(buildHunks(["a"], ["a"])).toEqual([]);
});

test("buildHunks groups a single change with context", () => {
	const hunks = buildHunks(
		["1", "2", "3", "4", "5", "6", "7"],
		["1", "2", "X", "4", "5", "6", "7"],
		1,
	);
	expect(hunks).toHaveLength(1);
	expect(hunks[0].oldStart).toBe(2);
	expect(hunks[0].newStart).toBe(2);
	expect(hunks[0].ops.map((o) => o.type)).toEqual([
		"equal",
		"remove",
		"add",
		"equal",
	]);
});

test("buildHunks merges nearby changes into one hunk", () => {
	const hunks = buildHunks(
		["1", "2", "3", "4", "5", "6", "7"],
		["1", "X", "3", "4", "Y", "6", "7"],
		1,
	);
	expect(hunks).toHaveLength(1);
});

test("buildHunks keeps far-apart changes in separate hunks", () => {
	const hunks = buildHunks(
		["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"],
		["X", "2", "3", "4", "5", "6", "7", "8", "9", "Y"],
		1,
	);
	expect(hunks).toHaveLength(2);
});

test("unifiedDiff renders headers and hunk markers", () => {
	const out = unifiedDiff("src/a.ts", "one\ntwo\nthree\n", "one\ntwo\nfour\n");
	expect(out).toContain("--- a/src/a.ts");
	expect(out).toContain("+++ b/src/a.ts");
	expect(out).toContain("@@");
	expect(out).toContain("-three");
	expect(out).toContain("+four");
});

test("unifiedDiff returns empty string when nothing changed", () => {
	expect(unifiedDiff("a.ts", "same\n", "same\n")).toBe("");
});

test("unifiedDiff handles a brand-new file (empty before)", () => {
	const out = unifiedDiff("new.ts", "", "export const x = 1;\n");
	expect(out).toContain("+export const x = 1;");
});

test("diffSummary counts added and removed lines", () => {
	expect(diffSummary("a\nb\n", "a\nc\nd\n")).toEqual({ added: 2, removed: 1 });
	expect(diffSummary("a\n", "a\n")).toEqual({ added: 0, removed: 0 });
});

test("unifiedDiffWithSummary matches diffSummary and unifiedDiff", () => {
	const a = "one\ntwo\nthree\nfour\n";
	const b = "one\ntwo-edited\nthree\nfour\nfive\n";
	const combined = unifiedDiffWithSummary("src/a.ts", a, b);
	expect(combined.diff).toBe(unifiedDiff("src/a.ts", a, b));
	expect({ added: combined.added, removed: combined.removed }).toEqual(diffSummary(a, b));
	expect(unifiedDiffWithSummary("src/a.ts", a, a)).toEqual({ diff: "", added: 0, removed: 0 });
});

test("diffLines reconstructs arbitrary random inputs accurately", () => {
	let seed = 1337;
	const rand = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed;
	};
	const vocab = ["a", "b", "c", "d", "e", "f", ""];
	for (let t = 0; t < 120; t++) {
		const n = rand() % 40;
		const m = rand() % 40;
		const before = Array.from({ length: n }, () => vocab[rand() % vocab.length]);
		const after = Array.from({ length: m }, () => vocab[rand() % vocab.length]);
		const ops = diffLines(before, after);
		const recBefore = [];
		const recAfter = [];
		for (const op of ops) {
			if (op.type === "equal") {
				recBefore.push(op.line);
				recAfter.push(op.line);
			} else if (op.type === "remove") {
				recBefore.push(op.line);
			} else {
				recAfter.push(op.line);
			}
		}
		expect(recBefore).toEqual(before);
		expect(recAfter).toEqual(after);
		const sum = diffSummary(before.join("\n"), after.join("\n"));
		const combined = unifiedDiffWithSummary("f.txt", before.join("\n"), after.join("\n"));
		expect({ added: combined.added, removed: combined.removed }).toEqual(sum);
	}
});

test("diff handles 5,000-line inputs without quadratic blowup", () => {
	const a = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n") + "\n";
	const b = Array.from({ length: 5000 }, (_, i) => (i === 2500 ? "line 2500 edited" : `line ${i}`)).join("\n") + "\n";
	const res = unifiedDiffWithSummary("big.ts", a, b);
	expect(res.added).toBe(1);
	expect(res.removed).toBe(1);
	expect(res.diff).toContain("-line 2500");
	expect(res.diff).toContain("+line 2500 edited");
});
