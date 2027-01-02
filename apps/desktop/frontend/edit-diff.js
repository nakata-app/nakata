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

/** Count '\n' characters in [from, to) using native indexOf jumps. */
function countNewlines(text, from, to) {
	let lines = 0;
	let pos = text.indexOf("\n", from);
	while (pos !== -1 && pos < to) {
		lines++;
		pos = text.indexOf("\n", pos + 1);
	}
	return lines;
}

/** 1-based line number of a character offset. */
function lineAt(text, offset, hintPos = 0, hintLine = 1) {
	if (offset >= hintPos) return hintLine + countNewlines(text, hintPos, offset);
	return 1 + countNewlines(text, 0, offset);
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
		// Fast path for non-overlapping ordered MultiEdits: avoid copying a huge
		// string on every edit while staying exact by falling back if an edit
		// precedes/overlaps a prior replacement or misses the base snapshot.
		const canDefer = name === "MultiEdit" && running !== null && running !== "" && edits.length > 1;
		let base = canDefer ? running : null;
		let lineDelta = 0;
		let lastEnd = -1;
		let hintPos = 0;
		let hintLine = 1;
		const appliedPatches = [];
		const materialize = () => {
			if (base === null) return;
			let out = "";
			let cursor = 0;
			for (const p of appliedPatches) {
				out += base.slice(cursor, p.start) + p.newS;
				cursor = p.end;
			}
			running = out + base.slice(cursor);
			base = null;
			appliedPatches.length = 0;
		};
		edits.forEach((edit, i) => {
			const oldS = str(edit?.old_string ?? edit?.oldString);
			const newS = str(edit?.new_string ?? edit?.newString);
			if (!oldS && !newS) return;
			let start = null;
			if (base !== null) {
				const at = oldS ? base.indexOf(oldS) : -1;
				let safe = at !== -1 && at >= lastEnd;
				if (safe && appliedPatches.length > 0) {
					const ctx = Math.max(0, oldS.length - 1);
					for (let pIdx = 0; pIdx < appliedPatches.length; pIdx++) {
						const p = appliedPatches[pIdx];
						const prevEnd = pIdx > 0 ? appliedPatches[pIdx - 1].end : 0;
						const nextStart = pIdx + 1 < appliedPatches.length ? appliedPatches[pIdx + 1].start : base.length;
						if (prevEnd > p.start - ctx || nextStart < p.end + ctx) {
							safe = false;
							break;
						}
						const before = base.slice(Math.max(0, p.start - ctx), p.start);
						const after = base.slice(p.end, Math.min(base.length, p.end + ctx));
						if ((before + p.newS + after).includes(oldS)) {
							safe = false;
							break;
						}
					}
				}
				if (safe) {
					const line = lineAt(base, at, hintPos, hintLine);
					hintPos = at;
					hintLine = line;
					start = line + lineDelta;
					const end = at + oldS.length;
					appliedPatches.push({ start: at, end, newS });
					lineDelta += countNewlines(newS, 0, newS.length) - countNewlines(oldS, 0, oldS.length);
					lastEnd = end;
				} else {
					materialize();
				}
			}
			if (base === null) {
				start = locate(running, oldS, newS);
			}
			if (i > 0 && rows.length) rows.push({ type: "gap", oldNo: null, newNo: null, line: "" });
			rows.push(...replacementRows(oldS, newS, start));
			// Later edits in a batch see the file as the earlier ones left it.
			if (base === null && running !== null && oldS && running.includes(oldS)) {
				running = running.replace(oldS, newS);
			}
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
