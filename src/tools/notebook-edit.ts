// notebook-edit.ts, Svelka NotebookEdit tool
// Edit cells of a Jupyter (.ipynb) notebook: replace | insert | delete.
//
// Ported from svelka src/tools/notebook-edit.ts (itself a faithful port of
// svelka/src/tools/NotebookEditTool), stripped of all TUI/
// zod/buildTool coupling. Provider-neutral; zero new npm deps.
//
// Faithful behaviors (reference parity):
//   • read-before-edit + staleness check via ctx.readFileState (same as Write).
//   • edit_mode: replace (default) | insert | delete.
//   • insert: places new cell AFTER cell_id, or at index 0 if omitted;
//     cell_type is REQUIRED for insert.
//   • cell_id resolves: real cell.id first, then "cell-N" index form;
//     bare numerics are NOT accepted (wrong-cell-edit hazard).
//   • replace at one-past-the-end is promoted to insert (defaults to code cell).
//   • code cells reset execution_count + outputs when their source changes.
//   • notebook re-serialized with JSON indent 1 (reference IPYNB_INDENT).
//   • CRLF round-trip: a CRLF notebook stays CRLF after the edit.

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, } from "node:path";
import { expandToolPath, freshReadError, recordFileStateAt } from "./file-state.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// ── Minimal notebook types (only fields we read/write) ──────────────────────

interface NotebookCell {
	cell_type: string;
	id?: string;
	source: string | string[];
	metadata?: Record<string, unknown>;
	execution_count?: number | null;
	outputs?: unknown[];
}

interface NotebookContent {
	cells: NotebookCell[];
	metadata: { language_info?: { name?: string } } & Record<string, unknown>;
	nbformat: number;
	nbformat_minor: number;
}

// ── Path helpers (faithful to svelka's shared conventions) ─────────────


function mtimeMs(path: string): number {
	try {
		return Math.floor(statSync(path).mtimeMs);
	} catch {
		return 0;
	}
}

// ── parseCellId: "cell-N" only, bare numerics are intentionally rejected ───
// Reference: svelka notebook-edit.ts parseCellId (verbatim).
// A bare number like "2" would silently edit the wrong cell; rejecting it is
// the safer default (reference behavior).

function parseCellId(id: string): number | undefined {
	// Canonical index only: "cell-01" would otherwise silently resolve to index 1
	// and edit the second cell, the wrong-cell hazard bare numerics are rejected
	// to avoid.
	const m = id.match(/^cell-(0|[1-9]\d*)$/);
	if (m?.[1]) {
		const index = Number.parseInt(m[1], 10);
		return Number.isNaN(index) ? undefined : index;
	}
	return undefined;
}

// ── execute ──────────────────────────────────────────────────────────────────

async function executeNotebookEdit(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<ToolResultData> {
	// ── input extraction + validation ────────────────────────────────────────
	const rawPath = input["notebook_path"];
	if (typeof rawPath !== "string" || rawPath.trim() === "") {
		return {
			content: "notebook_path must be a non-empty string.",
			isError: true,
		};
	}

	const rawNewSource = input["new_source"];

	const cell_id =
		typeof input["cell_id"] === "string" ? input["cell_id"] : undefined;

	const rawCellType = input["cell_type"];
	if (
		rawCellType !== undefined &&
		rawCellType !== "code" &&
		rawCellType !== "markdown"
	) {
		return {
			content: 'cell_type must be "code" or "markdown".',
			isError: true,
		};
	}
	let cellType = rawCellType as "code" | "markdown" | undefined;

	const rawEditMode = input["edit_mode"];
	if (
		rawEditMode !== undefined &&
		rawEditMode !== "replace" &&
		rawEditMode !== "insert" &&
		rawEditMode !== "delete"
	) {
		return {
			content: 'edit_mode must be "replace", "insert", or "delete".',
			isError: true,
		};
	}
	const editMode = (rawEditMode ?? "replace") as "replace" | "insert" | "delete";
	// new_source is required for replace/insert; it is unused (and optional) for
	// delete, where the schema no longer forces it.
	if (editMode !== "delete" && typeof rawNewSource !== "string") {
		return {
			content: "new_source must be a string for edit_mode replace or insert.",
			isError: true,
		};
	}
	const new_source = typeof rawNewSource === "string" ? rawNewSource : "";

	// ── resolve + validate path ──────────────────────────────────────────────
	const fullPath = expandToolPath(rawPath.trim(), ctx.cwd);

	if (extname(fullPath) !== ".ipynb") {
		return {
			content:
				"File must be a Jupyter notebook (.ipynb file). For editing other file types, use the Edit tool.",
			isError: true,
		};
	}

	if (editMode === "insert" && !cellType) {
		return {
			content: "Cell type is required when using edit_mode=insert.",
			isError: true,
		};
	}

	// ── read the notebook ONCE, the same bytes are reused for the staleness
	//    check and the parse below, so there is no second on-disk read (closes
	//    the read-then-read TOCTOU window). ──────────────────────────────────
	let content: string;
	try {
		content = readFileSync(fullPath, "utf-8");
	} catch {
		return { content: "Notebook file does not exist.", isError: true };
	}

	// ── read-before-edit + staleness (svelka readFileState contract) ─────────
	const readError = freshReadError(ctx, fullPath, {
		content,
		mtimeMs: mtimeMs(fullPath),
	});
	if (readError) return { content: readError, isError: true };

	let notebook: NotebookContent;
	try {
		notebook = JSON.parse(content) as NotebookContent;
	} catch {
		return { content: "Notebook is not valid JSON.", isError: true };
	}
	if (!Array.isArray(notebook.cells)) {
		return { content: "Notebook is not valid JSON.", isError: true };
	}

	// ── resolve target cell index ────────────────────────────────────────────
	let cellIndex: number;
	if (!cell_id) {
		if (editMode !== "insert") {
			return {
				content: "Cell ID must be specified when not inserting a new cell.",
				isError: true,
			};
		}
		cellIndex = 0; // insert at the beginning
	} else {
		cellIndex = notebook.cells.findIndex((c) => c.id === cell_id);
		if (cellIndex === -1) {
			const parsed = parseCellId(cell_id);
			if (parsed === undefined) {
				return {
					content: `Cell with ID "${cell_id}" not found in notebook.`,
					isError: true,
				};
			}
			// Replace at one-past-the-end is promoted to insert below, so index
			// === cells.length is legal for replace. Insert and delete still need
			// an existing cell.
			const pastTheEndReplace =
				editMode === "replace" && parsed === notebook.cells.length;
			if (!notebook.cells[parsed] && !pastTheEndReplace) {
				return {
					content: `Cell with index ${parsed} does not exist in notebook.`,
					isError: true,
				};
			}
			cellIndex = parsed;
		}
		if (editMode === "insert") {
			cellIndex += 1; // insert AFTER the referenced cell
		}
	}

	// ── promote replace-at-end to insert ────────────────────────────────────
	let mode = editMode;
	if (mode === "replace" && cellIndex === notebook.cells.length) {
		mode = "insert";
		if (!cellType) cellType = "code";
	}

	// ── id generation (nbformat >= 4.5 carries cell ids) ────────────────────
	const supportsIds =
		notebook.nbformat > 4 ||
		(notebook.nbformat === 4 && notebook.nbformat_minor >= 5);
	let resultCellId: string | undefined = cell_id;

	// ── apply the edit ───────────────────────────────────────────────────────
	if (mode === "delete") {
		notebook.cells.splice(cellIndex, 1);
	} else if (mode === "insert") {
		const newId = supportsIds
			? Math.random().toString(36).substring(2, 15)
			: undefined;
		resultCellId = newId ?? cell_id;
		const newCell: NotebookCell =
			cellType === "markdown"
				? { cell_type: "markdown", id: newId, source: new_source, metadata: {} }
				: {
						cell_type: "code",
						id: newId,
						source: new_source,
						metadata: {},
						execution_count: null,
						outputs: [],
					};
		notebook.cells.splice(cellIndex, 0, newCell);
	} else {
		// replace
		const target = notebook.cells[cellIndex];
		if (!target) {
			return {
				content: `Cell with index ${cellIndex} does not exist in notebook.`,
				isError: true,
			};
		}
		target.source = new_source;
		if (target.cell_type === "code") {
			target.execution_count = null;
			target.outputs = [];
		}
		if (cellType && cellType !== target.cell_type) {
			target.cell_type = cellType;
		}
	}

	// ── serialize (indent 1, CRLF round-trip) ────────────────────────────────
	let updated = JSON.stringify(notebook, null, 1);
	// Preserve the original line endings: if the source file used CRLF, keep it.
	if (content.includes("\r\n")) {
		updated = updated.replaceAll("\r\n", "\n").split("\n").join("\r\n");
	}

	// ── write ────────────────────────────────────────────────────────────────
	try {
		writeFileSync(fullPath, updated, "utf-8");
	} catch (err: unknown) {
		return {
			content: `Error writing notebook: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}

	// ── update readFileState post-write (invalidates stale entries) ──────────
	// Faithful to svelka write.ts lines 176-180 and svelka notebook-edit.ts
	// setFileState call. This lets a subsequent Edit/Write see the post-edit mtime
	// without requiring an explicit re-read.
	const postMtime = mtimeMs(fullPath);
	recordFileStateAt(ctx, fullPath, updated, postMtime);

	// ── result message (echoed source is capped so a large cell body does not
	//    flood the model context) ─────────────────────────────────────────────
	if (mode === "delete") {
		return { content: `Deleted cell ${resultCellId}` };
	}
	const echo =
		new_source.length > 200 ? `${new_source.slice(0, 200)}…` : new_source;
	if (mode === "insert") {
		return { content: `Inserted cell ${resultCellId} with ${echo}` };
	}
	return { content: `Updated cell ${resultCellId} with ${echo}` };
}

// ── Tool export ──────────────────────────────────────────────────────────────

export const notebookEditTool: Tool = {
	name: "NotebookEdit",
	description:
		"Edit a cell of a Jupyter notebook (.ipynb). You MUST Read the notebook " +
		"first. edit_mode: replace (default) | insert | delete. " +
		"For insert, the new cell is placed AFTER cell_id (or at the start if omitted) " +
		"and cell_type is required. " +
		"Code cells have their outputs/execution_count reset when their source changes.",
	inputSchema: {
		type: "object",
		properties: {
			notebook_path: {
				type: "string",
				description:
					"The absolute path to the Jupyter notebook file to edit (must be absolute, not relative).",
			},
			cell_id: {
				type: "string",
				description:
					"The ID (or \"cell-N\" index) of the cell to edit. When inserting, the new cell goes AFTER this cell, or at the beginning if omitted.",
			},
			new_source: {
				type: "string",
				description: "The new source for the cell.",
			},
			cell_type: {
				type: "string",
				enum: ["code", "markdown"],
				description:
					"The type of the cell (code or markdown). Defaults to the current cell type. Required when edit_mode=insert.",
			},
			edit_mode: {
				type: "string",
				enum: ["replace", "insert", "delete"],
				description:
					"The type of edit to make. Defaults to replace.",
			},
		},
		required: ["notebook_path"],
		additionalProperties: false,
	},
	readOnly: false,
	// Write-enabled: a Zeus worker whose profile lists "NotebookEdit" may modify notebooks.
	zeusEligible: true,
	execute: executeNotebookEdit,
};
