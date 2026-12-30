// Pure unified-diff builder for the review rail. Two texts in, a hunked
// unified diff out — deterministic and testable, no DOM involved.
//
// Uses common prefix/suffix trimming plus Myers' O((N+M)D) linear-space
// divide-and-conquer edit script algorithm so even 5,000+ line files diff in
// sub-millisecond time for typical edits without quadratic memory allocation.

/** Split text into lines. "a\nb" -> ["a", "b"]; a trailing newline produces a
 *  trailing "" slot ("a\n" -> ["a", ""]) so line counts match editors. */
export function splitLines(text) {
	if (text === "") return [];
	return text.split("\n");
}

function internLines(before, after, prefix, nMid, mMid) {
	const ids = new Map();
	let nextId = 1;
	const a = new Int32Array(nMid);
	const b = new Int32Array(mMid);
	for (let i = 0; i < nMid; i++) {
		const line = before[prefix + i];
		let id = ids.get(line);
		if (id === undefined) {
			id = nextId++;
			ids.set(line, id);
		}
		a[i] = id;
	}
	for (let j = 0; j < mMid; j++) {
		const line = after[prefix + j];
		let id = ids.get(line);
		if (id === undefined) {
			id = nextId++;
			ids.set(line, id);
		}
		b[j] = id;
	}
	return [a, b];
}

function findMiddleSnake(a, a0, N, b, b0, M, vf, vb, offset) {
	const delta = N - M;
	const odd = (delta & 1) !== 0;
	const maxD = Math.ceil((N + M) / 2);

	vf[offset + 1] = 0;
	vb[offset + 1] = 0;

	for (let d = 0; d <= maxD; d++) {
		// Forward pass
		for (let k = -d; k <= d; k += 2) {
			let x;
			if (k === -d || (k !== d && vf[offset + k - 1] < vf[offset + k + 1])) {
				x = vf[offset + k + 1];
			} else {
				x = vf[offset + k - 1] + 1;
			}
			let y = x - k;
			const xStart = x;
			const yStart = y;
			while (x < N && y < M && a[a0 + x] === b[b0 + y]) {
				x++;
				y++;
			}
			vf[offset + k] = x;
			if (odd) {
				const bk = delta - k;
				if (bk >= -(d - 1) && bk <= d - 1 && x + vb[offset + bk] >= N) {
					return [xStart, yStart, x, y];
				}
			}
		}

		// Backward pass
		for (let bk = -d; bk <= d; bk += 2) {
			let u;
			if (bk === -d || (bk !== d && vb[offset + bk - 1] < vb[offset + bk + 1])) {
				u = vb[offset + bk + 1];
			} else {
				u = vb[offset + bk - 1] + 1;
			}
			let v = u - bk;
			const uStart = u;
			const vStart = v;
			while (u < N && v < M && a[a0 + N - 1 - u] === b[b0 + M - 1 - v]) {
				u++;
				v++;
			}
			vb[offset + bk] = u;
			if (!odd) {
				const fk = delta - bk;
				if (fk >= -d && fk <= d && vf[offset + fk] + u >= N) {
					return [N - u, M - v, N - uStart, M - vStart];
				}
			}
		}
	}
	return [0, 0, 0, 0];
}

function diffRec(a, a0, a1, b, b0, b1, vf, vb, offset, before, after, prefix, ops) {
	// Trim local common prefix/suffix first to keep subproblems minimal.
	let pre = 0;
	while (a0 + pre < a1 && b0 + pre < b1 && a[a0 + pre] === b[b0 + pre]) {
		ops.push({ type: "equal", line: before[prefix + a0 + pre] });
		pre++;
	}
	a0 += pre;
	b0 += pre;

	let suf = 0;
	while (a1 - suf > a0 && b1 - suf > b0 && a[a1 - 1 - suf] === b[b1 - 1 - suf]) {
		suf++;
	}
	const sufStart = a1 - suf;
	a1 -= suf;
	b1 -= suf;

	const N = a1 - a0;
	const M = b1 - b0;
	if (N === 0) {
		for (let j = b0; j < b1; j++) ops.push({ type: "add", line: after[prefix + j] });
	} else if (M === 0) {
		for (let i = a0; i < a1; i++) ops.push({ type: "remove", line: before[prefix + i] });
	} else {
		const [x0, y0, x1, y1] = findMiddleSnake(a, a0, N, b, b0, M, vf, vb, offset);
		diffRec(a, a0, a0 + x0, b, b0, b0 + y0, vf, vb, offset, before, after, prefix, ops);
		for (let i = x0; i < x1; i++) {
			ops.push({ type: "equal", line: before[prefix + a0 + i] });
		}
		diffRec(a, a0 + x1, a1, b, b0 + y1, b1, vf, vb, offset, before, after, prefix, ops);
	}

	for (let i = 0; i < suf; i++) {
		ops.push({ type: "equal", line: before[prefix + sufStart + i] });
	}
}

/** Build an edit script between two line arrays using Myers' linear-space diff.
 *  Returns ops in order: { type: "equal"|"remove"|"add", line }. */
export function diffLines(before, after) {
	const n = before.length;
	const m = after.length;
	let prefix = 0;
	while (prefix < n && prefix < m && before[prefix] === after[prefix]) prefix++;
	let suffix = 0;
	while (suffix < n - prefix && suffix < m - prefix && before[n - 1 - suffix] === after[m - 1 - suffix]) {
		suffix++;
	}

	const nMid = n - prefix - suffix;
	const mMid = m - prefix - suffix;
	const ops = [];
	for (let i = 0; i < prefix; i++) ops.push({ type: "equal", line: before[i] });

	if (nMid === 0) {
		for (let j = 0; j < mMid; j++) ops.push({ type: "add", line: after[prefix + j] });
	} else if (mMid === 0) {
		for (let i = 0; i < nMid; i++) ops.push({ type: "remove", line: before[prefix + i] });
	} else {
		const [a, b] = internLines(before, after, prefix, nMid, mMid);
		const maxD = Math.ceil((nMid + mMid) / 2);
		const offset = maxD + 1;
		const size = 2 * maxD + 3;
		const vf = new Int32Array(size);
		const vb = new Int32Array(size);
		diffRec(a, 0, nMid, b, 0, mMid, vf, vb, offset, before, after, prefix, ops);
	}

	for (let i = n - suffix; i < n; i++) ops.push({ type: "equal", line: before[i] });
	return ops;
}

/** Group an edit script into hunks with the given context line count. Each
 *  hunk is { oldStart, oldLines, newStart, newLines, ops } where ops is the
 *  equal/remove/add slice (context included). */
export function buildHunks(before, after, context = 3) {
	const ops = diffLines(before, after);
	const merged = [];
	for (let index = 0; index < ops.length; index++) {
		if (ops[index].type === "equal") continue;
		const from = Math.max(0, index - context);
		const to = Math.min(ops.length - 1, index + context);
		const last = merged[merged.length - 1];
		if (last && from <= last.to + 1) {
			last.to = Math.max(last.to, to);
		} else {
			merged.push({ from, to });
		}
	}
	if (merged.length === 0) return [];

	// Single linear pass to compute oldStart/newStart/counts without O(H*N) slicing.
	const hunks = new Array(merged.length);
	let oldPos = 1;
	let newPos = 1;
	let opIdx = 0;
	for (let h = 0; h < merged.length; h++) {
		const { from, to } = merged[h];
		while (opIdx < from) {
			const t = ops[opIdx++].type;
			if (t !== "add") oldPos++;
			if (t !== "remove") newPos++;
		}
		const oldStart = oldPos;
		const newStart = newPos;
		let oldLines = 0;
		let newLines = 0;
		const slice = ops.slice(from, to + 1);
		while (opIdx <= to) {
			const t = ops[opIdx++].type;
			if (t !== "add") {
				oldLines++;
				oldPos++;
			}
			if (t !== "remove") {
				newLines++;
				newPos++;
			}
		}
		hunks[h] = { oldStart, oldLines, newStart, newLines, ops: slice };
	}
	return hunks;
}

function formatHunks(path, hunks) {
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

/** Render a full unified diff string for one file, e.g.
 *  "--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,3 +1,3 @@\n..." */
export function unifiedDiff(path, before, after, context = 3) {
	if (before === after) return "";
	const hunks = buildHunks(splitLines(before), splitLines(after), context);
	return formatHunks(path, hunks);
}

/** Single-pass unified diff + net added/removed counts for review cards. */
export function unifiedDiffWithSummary(path, before, after, context = 3) {
	if (before === after) return { diff: "", added: 0, removed: 0 };
	const hunks = buildHunks(splitLines(before), splitLines(after), context);
	let added = 0;
	let removed = 0;
	for (const hunk of hunks) {
		for (const op of hunk.ops) {
			if (op.type === "add") added++;
			else if (op.type === "remove") removed++;
		}
	}
	return { diff: formatHunks(path, hunks), added, removed };
}

/** Quick summary for a file's review card: net added/removed line counts. */
export function diffSummary(before, after) {
	if (before === after) return { added: 0, removed: 0 };
	const beforeLines = splitLines(before);
	const afterLines = splitLines(after);
	const n = beforeLines.length;
	const m = afterLines.length;
	let prefix = 0;
	while (prefix < n && prefix < m && beforeLines[prefix] === afterLines[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < n - prefix &&
		suffix < m - prefix &&
		beforeLines[n - 1 - suffix] === afterLines[m - 1 - suffix]
	) {
		suffix++;
	}
	const nMid = n - prefix - suffix;
	const mMid = m - prefix - suffix;
	if (nMid === 0) return { added: mMid, removed: 0 };
	if (mMid === 0) return { added: 0, removed: nMid };

	// Forward-only Myers to find exact edit distance D = added + removed.
	const [a, b] = internLines(beforeLines, afterLines, prefix, nMid, mMid);
	const maxD = nMid + mMid;
	const offset = maxD + 1;
	const v = new Int32Array(2 * maxD + 3);
	v[offset + 1] = 0;
	for (let d = 0; d <= maxD; d++) {
		for (let k = -d; k <= d; k += 2) {
			let x;
			if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
				x = v[offset + k + 1];
			} else {
				x = v[offset + k - 1] + 1;
			}
			let y = x - k;
			while (x < nMid && y < mMid && a[x] === b[y]) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= nMid && y >= mMid) {
				const delta = mMid - nMid;
				return {
					added: (d + delta) / 2,
					removed: (d - delta) / 2,
				};
			}
		}
	}
	return { added: mMid, removed: nMid };
}
