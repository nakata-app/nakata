// Inline diff for the agent's file edits (Edit / Write / MultiEdit), shown in
// the conversation under the step that made them. Pure: tool input plus the
// file content seen around the edit in, numbered diff rows out.
//
// Line numbers come from where the edit sits in the file. The snapshot may be
// read just before or just after the tool ran, so the edit is located by its
// old text first and by its new text second: lines above the edit point keep
// their numbers either way.

import { buildHunks, splitLines } from "./diff.js";

/** Above this many lines per side the LCS table gets expensive; the diff falls
 *  back to a plain removed-then-added listing. */
const MAX_DIFF_LINES = 1500;

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

export function isEditTool(name) {
	return EDIT_TOOLS.has(name);
}

function str(value) {
	return typeof value === "string" ? value : "";
}

/** 1-based line number of a character offset. */
function lineAt(text, offset) {
	let line = 1;
	for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
	return line;
}

/** Where an old→new replacement starts in `content` (1-based), or null. */
function locate(content, oldS, newS) {
	if (typeof content !== "string" || content === "") return null;
	if (oldS) {
		const at = content.indexOf(oldS);
		if (at !== -1) return lineAt(content, at);
	}
	if (newS) {
		const at = content.indexOf(newS);
		if (at !== -1) return lineAt(content, at);
	}
	return null;
}

/** Rows for one replacement. `start` numbers the first line (null = unknown). */
function replacementRows(oldS, newS, start) {
	const before = splitLines(oldS);
	const after = splitLines(newS);
	const rows = [];
	if (before.length > MAX_DIFF_LINES || after.length > MAX_DIFF_LINES) {
		before.forEach((line, i) => rows.push({ type: "remove", oldNo: start === null ? null : start + i, newNo: null, line }));
		after.forEach((line, i) => rows.push({ type: "add", oldNo: null, newNo: start === null ? null : start + i, line }));
		return rows;
	}
	const hunks = buildHunks(before, after, 3);
	hunks.forEach((hunk, h) => {
		if (h > 0) rows.push({ type: "gap", oldNo: null, newNo: null, line: "" });
		let oldNo = hunk.oldStart;
		let newNo = hunk.newStart;
		const num = (n) => (start === null ? null : start - 1 + n);
		for (const op of hunk.ops) {
			if (op.type === "equal") rows.push({ type: "equal", oldNo: num(oldNo++), newNo: num(newNo++), line: op.line });
			else if (op.type === "remove") rows.push({ type: "remove", oldNo: num(oldNo++), newNo: null, line: op.line });
			else rows.push({ type: "add", oldNo: null, newNo: num(newNo++), line: op.line });
		}
	});
	return rows;
}

/**
 * Build the inline diff for an edit-family tool call.
 * Returns null for other tools or when the input carries no edit.
 * { path, added, removed, rows: [{ type: "equal"|"add"|"remove"|"gap", oldNo, newNo, line }] }
 */
export function editDiff(name, input, content) {
	if (!isEditTool(name) || !input || typeof input !== "object") return null;
	const path = str(input.file_path ?? input.path);
	let rows = [];
	if (name === "Write") {
		const next = str(input.content);
		// Overwriting a file we saw before the write: show what changed. A new
		// file (or a snapshot that already holds the new content) is all added.
		if (typeof content === "string" && content !== "" && content !== next) {
			rows = replacementRows(content, next, 1);
		} else {
			rows = splitLines(next).map((line, i) => ({ type: "add", oldNo: null, newNo: i + 1, line }));
		}
	} else {
		const edits =
			name === "MultiEdit"
				? (Array.isArray(input.edits) ? input.edits : [])
				: [input];
		let running = typeof content === "string" ? content : null;
		edits.forEach((edit, i) => {
			const oldS = str(edit?.old_string ?? edit?.oldString);
			const newS = str(edit?.new_string ?? edit?.newString);
			if (!oldS && !newS) return;
			const start = locate(running, oldS, newS);
			if (i > 0 && rows.length) rows.push({ type: "gap", oldNo: null, newNo: null, line: "" });
			rows.push(...replacementRows(oldS, newS, start));
			// Later edits in a batch see the file as the earlier ones left it.
			if (running !== null && oldS && running.includes(oldS)) running = running.replace(oldS, newS);
		});
	}
	if (rows.length === 0) return null;
	let added = 0;
	let removed = 0;
	for (const row of rows) {
		if (row.type === "add") added++;
		else if (row.type === "remove") removed++;
	}
	return { path, added, removed, rows };
}
