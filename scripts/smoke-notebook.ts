#!/usr/bin/env bun
// Smoke test: NotebookEdit (.ipynb cell replace/insert/delete), real cell-manipulation
// logic, reviewed in Fire-14 but previously untested. Deterministic (temp .ipynb files).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { notebookEditTool } from "../src/tools/notebook-edit.ts";
import { readTool } from "../src/tools/read.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const NOTEBOOK = JSON.stringify({
	cells: [
		{ cell_type: "code", id: "c1", source: "print(1)", metadata: {}, outputs: [], execution_count: null },
		{ cell_type: "markdown", id: "c2", source: "# hi", metadata: {} },
	],
	metadata: {},
	nbformat: 4,
	nbformat_minor: 5,
});

function newCtx(cwd: string): ToolContext {
	return { cwd, env: {}, readFileState: new Map() };
}
// Create a fresh notebook + a ctx that has "read" it (read-before-edit guard).
function freshNb(root: string, name: string): { path: string; ctx: ToolContext } {
	const path = join(root, name);
	writeFileSync(path, NOTEBOOK);
	const ctx = newCtx(root);
	ctx.readFileState.set(normalize(path), { content: NOTEBOOK, timestamp: 8e15 });
	return { path, ctx };
}
function cellsOf(path: string): { id?: string; source: unknown }[] {
	return (JSON.parse(readFileSync(path, "utf8")) as { cells: { id?: string; source: unknown }[] }).cells;
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-nb-"));
	try {
		// ── error guards ───────────────────────────────────────────────────────
		{
			const ctx = newCtx(root);
			const r = await notebookEditTool.execute({ notebook_path: join(root, "x.txt"), new_source: "y" }, ctx);
			check("rejects a non-.ipynb path", Boolean(r.isError));
		}
		{
			const { path, ctx } = freshNb(root, "e1.ipynb");
			const r = await notebookEditTool.execute({ notebook_path: path, cell_id: "c1" }, ctx);
			check("rejects missing new_source for replace", Boolean(r.isError));
		}
		{
			const { path, ctx } = freshNb(root, "e2.ipynb");
			const r = await notebookEditTool.execute({ notebook_path: path, new_source: "y", cell_type: "banana", cell_id: "c1" }, ctx);
			check("rejects an invalid cell_type", Boolean(r.isError));
		}
		{
			const { path, ctx } = freshNb(root, "e3.ipynb");
			const r = await notebookEditTool.execute({ notebook_path: path, new_source: "y", edit_mode: "frobnicate", cell_id: "c1" }, ctx);
			check("rejects an invalid edit_mode", Boolean(r.isError));
		}
		{
			const { path, ctx } = freshNb(root, "e4.ipynb");
			const r = await notebookEditTool.execute({ notebook_path: path, new_source: "y", edit_mode: "insert", cell_id: "c1" }, ctx);
			check("rejects insert without a cell_type", Boolean(r.isError));
		}
		{
			// no prior read → read-before-edit guard
			const path = join(root, "e5.ipynb");
			writeFileSync(path, NOTEBOOK);
			const r = await notebookEditTool.execute({ notebook_path: path, new_source: "y", cell_id: "c1" }, newCtx(root));
			check("rejects edit without a prior read", Boolean(r.isError));
		}
		{
			const { path, ctx } = freshNb(root, "e6.ipynb");
			const r = await notebookEditTool.execute({ notebook_path: path, new_source: "y", cell_id: "does-not-exist" }, ctx);
			check("rejects an unknown cell_id", Boolean(r.isError));
		}

		// ── replace ──────────────────────────────────────────────────────────────
		{
			const { path, ctx } = freshNb(root, "replace.ipynb");
			const r = await notebookEditTool.execute({ notebook_path: path, new_source: "print(2)", cell_id: "c1" }, ctx);
			const cells = cellsOf(path);
			check("replace updates the target cell source", !r.isError && JSON.stringify(cells[0]?.source).includes("print(2)"));
			check("replace keeps the cell count", cells.length === 2);
		}
		// ── insert ─────────────────────────────────────────────────────────────
		{
			const { path, ctx } = freshNb(root, "insert.ipynb");
			const r = await notebookEditTool.execute(
				{ notebook_path: path, new_source: "x = 1", cell_type: "code", edit_mode: "insert", cell_id: "c1" },
				ctx,
			);
			const cells = cellsOf(path);
			check("insert adds a cell", !r.isError && cells.length === 3);
			check("inserted cell lands after the referenced cell", JSON.stringify(cells[1]?.source).includes("x = 1"));
		}
		// ── delete ─────────────────────────────────────────────────────────────
		{
			const { path, ctx } = freshNb(root, "delete.ipynb");
			const r = await notebookEditTool.execute({ notebook_path: path, edit_mode: "delete", cell_id: "c2" }, ctx);
			const cells = cellsOf(path);
			check("delete removes the target cell", !r.isError && cells.length === 1 && cells[0]?.id === "c1");
		}

		// ── Read of .ipynb (the cells-with-outputs view) ─────────────────────────
		// A notebook with a code cell + its outputs and a markdown cell.
		const OUT_NB = JSON.stringify({
			cells: [
				{
					cell_type: "code",
					id: "k1",
					source: "print('hi')\n1+1",
					outputs: [
						{ output_type: "stream", name: "stdout", text: "hi\n" },
						{ output_type: "execute_result", data: { "text/plain": "2" } },
						{ output_type: "error", ename: "ValueError", evalue: "boom" },
					],
				},
				{ cell_type: "markdown", id: "k2", source: ["# Title\n", "body"] },
			],
			metadata: {},
			nbformat: 4,
			nbformat_minor: 5,
		});
		{
			const path = join(root, "read.ipynb");
			writeFileSync(path, OUT_NB);
			const ctx = newCtx(root);
			const r = await readTool.execute({ file_path: path }, ctx);
			const c = r.content;
			check("Read renders .ipynb (no longer 'not supported')", !r.isError && !c.includes("not yet supported"));
			check("Read shows cell source", c.includes("print('hi')") && c.includes("# Title") && c.includes("body"));
			check("Read shows a stream output", c.includes("[stdout]") && c.includes("hi"));
			check("Read shows an execute_result", c.includes("[result]") && c.includes("2"));
			check("Read shows an error output", c.includes("[error]") && c.includes("ValueError: boom"));
			check("Read labels cells by index and type", c.includes("<cell 0 (code)") && c.includes("<cell 1 (markdown)>"));
			// THE BUG FIX: reading the notebook must populate readFileState, so a
			// following NotebookEdit on the SAME ctx (no manual state seeding) succeeds.
			check("Read populates readFileState for the notebook path", ctx.readFileState.has(normalize(path)));
		}
		{
			// End-to-end through the REAL tools: Read → NotebookEdit, fresh ctx. Before
			// the fix, Read rejected .ipynb and never seeded state, so this edit failed
			// with 'File has not been read yet', NotebookEdit was unreachable.
			const path = join(root, "e2e.ipynb");
			writeFileSync(path, OUT_NB);
			const ctx = newCtx(root);
			const rd = await readTool.execute({ file_path: path }, ctx);
			const ed = await notebookEditTool.execute({ notebook_path: path, new_source: "print('edited')", cell_id: "k1" }, ctx);
			check("Read→NotebookEdit works end-to-end (real Read seeds state)", !rd.isError && !ed.isError);
			check("the end-to-end edit actually changed the cell", JSON.stringify(cellsOf(path)[0]?.source).includes("edited"));
		}
		{
			// Invalid JSON is a clear error, not a crash.
			const path = join(root, "bad.ipynb");
			writeFileSync(path, "{not json");
			const r = await readTool.execute({ file_path: path }, newCtx(root));
			check("Read reports invalid-JSON notebooks clearly", Boolean(r.isError) && r.content.includes("not valid JSON"));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-notebook: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
