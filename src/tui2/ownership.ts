// ownership.ts — multi-agent diff-ownership model for the activity timeline.
//
// Grounds ownership in REAL repository evidence, never in guesses:
//   • git diff -U0 hunk headers  → what changed, where, and the enclosing
//     symbol label (the trailing context after the second `@@`). No heavy
//     parser: git already reports the enclosing function/type on the hunk line.
//   • the svelka-lock registry (~/.svelka/peer-locks.json) → who, if anyone,
//     holds a path-level lock, and whether that holder is the current agent
//     (SVELKA_PEER) or another live peer, plus the peer's identity.
//
// Attribution rule (honest by construction):
//   • lock held by ME     → my uncommitted hunks are `mine`.
//   • lock held by a PEER → the file's hunks belong to that peer region;
//     identity comes from the lock holder. If my intended target overlaps a
//     peer-owned region, that single hunk is a `targetConflict` — but the rest
//     of the file is NOT blocked.
//   • no lock / no baseline attribution → `unknown` (never fabricate MINE/PEER
//     from line numbers alone).
//
// A file containing peer work is DISTINCT from my target hunk overlapping peer
// work: the former is informational, only the latter blocks.

export type OwnerClass = "mine" | "peer" | "unknown";

export interface HunkOwnership {
	owner: OwnerClass;
	/** Peer identity when the owner is a known peer (from the lock holder). */
	peerId?: string;
	/** 1-based start line in the new file. */
	startLine: number;
	/** 1-based inclusive end line in the new file (>= startLine). */
	endLine: number;
	/** Added / removed line counts for this hunk. */
	additions: number;
	deletions: number;
	/** Human-readable symbol label (function/type/section) when derivable. */
	label?: string;
}

/** Lock evidence for a single file, distilled from the svelka-lock registry. */
export interface LockInfo {
	/** "free" — no live holder; "mine" — held by the current agent; "peer" —
	 *  held by another live peer; "stale" — a dead holder record remains. */
	state: "free" | "mine" | "peer" | "stale";
	/** Holder identity when state is "peer" (or "stale"). */
	holder?: string;
}

export interface FileOwnershipSummary {
	file: string;
	mine: HunkOwnership[];
	peers: HunkOwnership[];
	unknown: HunkOwnership[];
	/** Set only when the CURRENT intended edit region overlaps a peer hunk. */
	targetConflict?: HunkOwnership;
	lock: LockInfo;
}

/** One parsed hunk from `git diff -U0`, owner-agnostic (attribution is a later,
 *  evidence-driven step). */
export interface RawHunk {
	startLine: number;
	endLine: number;
	additions: number;
	deletions: number;
	label?: string;
}

/** Extract a stable symbol label from a `@@ … @@ <context>` hunk header tail.
 *  Prefers a declared name (function/class/interface/type/const/export); falls
 *  back to the trimmed context, then to nothing (caller shows the line). */
export function labelFromHunkContext(context: string): string | undefined {
	const ctx = context.trim();
	if (!ctx) return undefined;
	// `export function foo(`, `function foo(`, `const foo =`, `class Foo`, …
	const m = ctx.match(
		/(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|enum)\s+([A-Za-z0-9_$]+)/,
	);
	if (m?.[1]) return m[1];
	// A bare `foo(...) {` style method/handler context.
	const m2 = ctx.match(/([A-Za-z0-9_$]+)\s*\(/);
	if (m2?.[1]) return m2[1];
	// Otherwise the trimmed context itself (bounded), never the raw @@ math.
	return ctx.length > 40 ? `${ctx.slice(0, 39)}…` : ctx;
}

/** Parse `git diff -U0 <file>` output into raw hunks. Robust to the several
 *  `@@` header shapes: `-a,b +c,d`, `-a +c`, `-a,0 +c,d`, etc. */
export function parseGitDiffHunks(diff: string): RawHunk[] {
	const hunks: RawHunk[] = [];
	for (const line of diff.split("\n")) {
		if (!line.startsWith("@@")) continue;
		// @@ -oldStart[,oldCount] +newStart[,newCount] @@ [context]
		const m = line.match(
			/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/,
		);
		if (!m) continue;
		const oldCount = m[2] === undefined ? 1 : Number(m[2]);
		const newStart = Number(m[3]);
		const newCount = m[4] === undefined ? 1 : Number(m[4]);
		const additions = newCount;
		const deletions = oldCount;
		// A pure deletion (newCount 0) anchors at the line it was removed after.
		const startLine = newCount === 0 ? newStart : newStart;
		const endLine = newCount === 0 ? newStart : newStart + newCount - 1;
		hunks.push({
			startLine,
			endLine,
			additions,
			deletions,
			label: labelFromHunkContext(m[5] ?? ""),
		});
	}
	return hunks;
}

/** True when two [start,end] line ranges overlap (inclusive). */
export function rangesOverlap(
	aStart: number,
	aEnd: number,
	bStart: number,
	bEnd: number,
): boolean {
	return aStart <= bEnd && bStart <= aEnd;
}

/**
 * Classify raw hunks into an ownership summary using REAL lock evidence.
 *
 * @param file        the file path (for the summary header)
 * @param hunks       raw hunks from parseGitDiffHunks
 * @param lock        distilled lock info for this file
 * @param target      optional [start,end] region the current agent intends to
 *                    edit; used only to detect a target-region conflict.
 */
export function classifyOwnership(
	file: string,
	hunks: RawHunk[],
	lock: LockInfo,
	target?: { startLine: number; endLine: number },
): FileOwnershipSummary {
	const mine: HunkOwnership[] = [];
	const peers: HunkOwnership[] = [];
	const unknown: HunkOwnership[] = [];
	// Evidence gate: without a lock signal we cannot honestly attribute a hunk.
	const ownerOf = (): OwnerClass =>
		lock.state === "mine" ? "mine" : lock.state === "peer" ? "peer" : "unknown";
	for (const h of hunks) {
		const owner = ownerOf();
		const item: HunkOwnership = {
			owner,
			peerId: owner === "peer" ? lock.holder : undefined,
			startLine: h.startLine,
			endLine: h.endLine,
			additions: h.additions,
			deletions: h.deletions,
			label: h.label,
		};
		if (owner === "mine") mine.push(item);
		else if (owner === "peer") peers.push(item);
		else unknown.push(item);
	}
	let targetConflict: HunkOwnership | undefined;
	if (target) {
		// A conflict exists ONLY when the intended region overlaps a PEER hunk.
		targetConflict = peers.find((h) =>
			rangesOverlap(target.startLine, target.endLine, h.startLine, h.endLine),
		);
	}
	return { file, mine, peers, unknown, targetConflict, lock };
}
