// Pure unified-diff builder for the review rail. Two texts in, a hunked
// unified diff out — deterministic and testable, no DOM involved.
//
// Diffing is line-based with a classic LCS trace; files up to a few thousand
// lines are well within budget for a review pane. The output shape mirrors
// `git diff --unified=3` closely enough that the added/removed coloring and
// hunk headers read naturally to anyone who has seen a diff.

/** Split text into lines. "a\nb" -> ["a", "b"]; a trailing newline produces a
 *  trailing "" slot ("a\n" -> ["a", ""]) so line counts match editors. */
export function splitLines(text) {
	if (text === "") return [];
	return text.split("\n");
}

/** Build an edit script between two line arrays using an LCS trace. Returns
 *  ops in order: { type: "equal"|"remove"|"add", line }. */
export function diffLines(before, after) {
	const n = before.length;
	const m = after.length;
	const dp = new Array(n + 1);
	for (let i = 0; i <= n; i++) dp[i] = new Array(m + 1).fill(0);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] =
				before[i] === after[j]
					? dp[i + 1][j + 1] + 1
					: Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}

	const ops = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (before[i] === after[j]) {
			ops.push({ type: "equal", line: before[i] });
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			ops.push({ type: "remove", line: before[i] });
			i++;
		} else {
			ops.push({ type: "add", line: after[j] });
			j++;
		}
	}
	while (i < n) {
		ops.push({ type: "remove", line: before[i] });
		i++;
	}
	while (j < m) {
		ops.push({ type: "add", line: after[j] });
		j++;
	}
	return ops;
}

/** Group an edit script into hunks with the given context line count. Each
 *  hunk is { oldStart, oldLines, newStart, newLines, ops } where ops is the
 *  equal/remove/add slice (context included). */
export function buildHunks(before, after, context = 3) {
	const ops = diffLines(before, after);
	const changeIndices = [];
	ops.forEach((op, index) => {
		if (op.type !== "equal") changeIndices.push(index);
	});
	if (changeIndices.length === 0) return [];

	// Expand each change into a context window, then merge overlapping or
	// adjacent windows into hunks.
	const windows = changeIndices.map((index) => ({
		from: Math.max(0, index - context),
		to: Math.min(ops.length - 1, index + context),
	}));
	const merged = [];
	for (const w of windows) {
		const last = merged[merged.length - 1];
		if (last && w.from <= last.to + 1) {
			last.to = Math.max(last.to, w.to);
		} else {
			merged.push({ from: w.from, to: w.to });
		}
	}

	return merged.map((w) => {
		const slice = ops.slice(w.from, w.to + 1);
		return {
			oldStart:
				ops.slice(0, w.from).filter((op) => op.type !== "add").length + 1,
			oldLines: slice.filter((op) => op.type !== "add").length,
			newStart:
				ops.slice(0, w.from).filter((op) => op.type !== "remove").length + 1,
			newLines: slice.filter((op) => op.type !== "remove").length,
			ops: slice,
		};
	});
}

/** Render a full unified diff string for one file, e.g.
 *  "--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,3 +1,3 @@\n..." */
export function unifiedDiff(path, before, after, context = 3) {
	const hunks = buildHunks(splitLines(before), splitLines(after), context);
	if (hunks.length === 0) return "";

	const out = [`--- a/${path}`, `+++ b/${path}`];
	for (const hunk of hunks) {
		out.push(
			`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
		);
		for (const op of hunk.ops) {
			if (op.type === "equal") out.push(` ${op.line}`);
			else if (op.type === "remove") out.push(`-${op.line}`);
			else out.push(`+${op.line}`);
		}
	}
	return out.join("\n");
}

/** Quick summary for a file's review card: net added/removed line counts. */
export function diffSummary(before, after) {
	const ops = diffLines(splitLines(before), splitLines(after));
	let added = 0;
	let removed = 0;
	for (const op of ops) {
		if (op.type === "remove") removed++;
		else if (op.type === "add") added++;
	}
	return { added, removed };
}
