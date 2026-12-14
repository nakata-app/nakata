// Pure helper for the editor's changed-line gutter. Ported from the former
// workbench prototype (apps/workbench/frontend/editor-utils.js, removed after
// d7ddeb77) so it stays unit-testable without a DOM or CodeMirror.

/** Which 0-based line indices in `content` differ from the on-disk
 *  `savedContent`. Intentionally NOT a real diff (no LCS/Myers alignment): a
 *  line is "changed" if it does not appear ANYWHERE in savedContent's line
 *  set, which is cheap enough to recompute on every keystroke. It undercounts
 *  a pure reorder (two existing lines swapped) as unchanged, and marks an
 *  edited line without context. The review pane's real `git diff` remains the
 *  source of truth for exact hunks; this is a hint only. */
export function changedLineSet(content, savedContent) {
	if (content === savedContent) return new Set();
	const savedLines = new Set(savedContent.split("\n"));
	const marks = new Set();
	content.split("\n").forEach((line, i) => {
		if (!savedLines.has(line)) marks.add(i);
	});
	return marks;
}
