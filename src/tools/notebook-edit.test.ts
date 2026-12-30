import { expect, test } from "bun:test";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { notebookEditTool } from "./notebook-edit.ts";
import type { ToolContext } from "./types.ts";

const NOTEBOOK = {
	cells: [
		{ cell_type: "code", id: "c0", source: "a", metadata: {}, execution_count: 3, outputs: [1] },
		{ cell_type: "code", id: "c1", source: "b", metadata: {}, execution_count: 1, outputs: [] },
	],
	metadata: {},
	nbformat: 4,
	nbformat_minor: 5,
};

function setup(): { ctx: ToolContext; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "nk-nb-"));
	const path = join(dir, "t.ipynb");
	const content = JSON.stringify(NOTEBOOK);
	writeFileSync(path, content);
	const ctx = {
		cwd: dir,
		readFileState: new Map([[normalize(path), { content, timestamp: Math.floor(statSync(path).mtimeMs) }]]),
	} as unknown as ToolContext;
	return { ctx, path };
}

test("replace at one-past-the-end promotes to insert", async () => {
	const { ctx, path } = setup();
	const res = await notebookEditTool.execute(
		{ notebook_path: path, cell_id: "cell-2", edit_mode: "replace", new_source: "new" },
		ctx,
	);
	expect(res.isError).toBeFalsy();
	const after = JSON.parse(await Bun.file(path).text());
	expect(after.cells).toHaveLength(3);
	expect(after.cells[2].source).toBe("new");
});

test("non-canonical cell-01 index is rejected instead of editing cell 1", async () => {
	const { ctx, path } = setup();
	const res = await notebookEditTool.execute(
		{ notebook_path: path, cell_id: "cell-01", edit_mode: "replace", new_source: "Z" },
		ctx,
	);
	expect(res.isError).toBe(true);
	const after = JSON.parse(await Bun.file(path).text());
	expect(after.cells[1].source).toBe("b");
});
