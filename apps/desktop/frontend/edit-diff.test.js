import { expect, test } from "bun:test";
import { editDiff, isEditTool } from "./edit-diff.js";

const FILE = ["import x from 'x';", "", "export function main() {", "  return 1;", "}", ""].join("\n");

const compact = (diff) =>
	diff.rows.map((r) => `${r.type[0]}${r.oldNo ?? "_"}/${r.newNo ?? "_"} ${r.line}`);

test("only edit-family tools produce a diff", () => {
	expect(isEditTool("Edit")).toBe(true);
	expect(isEditTool("Bash")).toBe(false);
	expect(editDiff("Read", { file_path: "a" }, FILE)).toBeNull();
});

test("an Edit is numbered from where it sits in the file", () => {
	const d = editDiff(
		"Edit",
		{ file_path: "src/main.ts", old_string: "export function main() {\n  return 1;", new_string: "export function main() {\n  return 2;" },
		FILE,
	);
	expect(d.path).toBe("src/main.ts");
	expect([d.added, d.removed]).toEqual([1, 1]);
	expect(compact(d)).toEqual(["e3/3 export function main() {", "r4/_   return 1;", "a_/4   return 2;"]);
});

test("a snapshot read after the edit still yields the right numbers", () => {
	const after = FILE.replace("return 1;", "return 2;");
	const d = editDiff("Edit", { file_path: "a", old_string: "  return 1;", new_string: "  return 2;" }, after);
	expect(compact(d)).toEqual(["r4/_   return 1;", "a_/4   return 2;"]);
});

test("without a snapshot the diff has no line numbers", () => {
	const d = editDiff("Edit", { file_path: "a", old_string: "a", new_string: "b" }, undefined);
	expect(compact(d)).toEqual(["r_/_ a", "a_/_ b"]);
});

test("a new file Write is all additions numbered from 1", () => {
	const d = editDiff("Write", { file_path: "n.txt", content: "one\ntwo" }, "");
	expect(compact(d)).toEqual(["a_/1 one", "a_/2 two"]);
	expect([d.added, d.removed]).toEqual([2, 0]);
});

test("overwriting a file shows only what changed", () => {
	const d = editDiff("Write", { file_path: "a", content: FILE.replace("return 1;", "return 3;") }, FILE);
	expect(d.added).toBe(1);
	expect(d.removed).toBe(1);
	expect(d.rows.find((r) => r.type === "add").newNo).toBe(4);
});

test("MultiEdit numbers each edit against the file the earlier edits left", () => {
	const d = editDiff(
		"MultiEdit",
		{
			file_path: "a",
			edits: [
				{ old_string: "import x from 'x';", new_string: "import x from 'x';\nimport y from 'y';" },
				{ old_string: "  return 1;", new_string: "  return y;" },
			],
		},
		FILE,
	);
	expect(d.rows.some((r) => r.type === "gap")).toBe(true);
	expect(d.rows.filter((r) => r.type === "add").map((r) => r.newNo)).toEqual([2, 5]);
});
