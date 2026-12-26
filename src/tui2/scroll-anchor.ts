// Pure scroll-geometry helpers for the transcript viewport.
//
// The transcript scroll offset is measured in DISPLAY LINES FROM THE BOTTOM
// (offset 0 = pinned to the live bottom = "follow" mode). renderView derives
// its window from that offset and reports the reachable ceiling via onLayout.
//
// The subtle part is keeping a user's reading position STABLE while the
// transcript grows from the bottom (streaming output, a new turn, a command
// band opening). If the offset were left untouched, a bottom-anchored offset
// would suddenly point at a different logical line and the viewport would jump.
// These helpers translate "keep the same content anchored" into the right new
// offset, and centralise the follow/anchor decision so entry.ts stays declarative.

/** True when the viewport is pinned to the live bottom (follow mode). */
export function isFollowing(scrollOffset: number): boolean {
	return scrollOffset <= 0;
}

/**
 * New scroll offset after the transcript's rendered height changes.
 *
 * - Following (offset 0): stay following — the window keeps tracking the bottom,
 *   so new output appears immediately.
 * - Scrolled up (offset > 0): preserve the reading position. The offset counts
 *   lines from the bottom, so when `added = newHeight - oldHeight` lines are
 *   appended below the viewport, the same content stays put only if the offset
 *   grows by exactly `added`. Growth above the current window (rare) uses the
 *   same delta because the anchor is measured from the bottom.
 *
 * The result is clamped to [0, maxScroll] by the caller once the next frame
 * reports its real ceiling; here we only compute the intent.
 */
export function anchoredScrollAfterGrowth(
	scrollOffset: number,
	oldHeight: number,
	newHeight: number,
): number {
	if (isFollowing(scrollOffset)) return 0;
	const added = newHeight - oldHeight;
	if (added === 0) return scrollOffset;
	// Content shrank: never let the offset go negative (that would flip to
	// follow); clamp at 0 so a big collapse gently returns toward the bottom.
	return Math.max(0, scrollOffset + added);
}

export interface TranscriptScrollLayout {
	maxScroll: number;
	/** `contentRow - contentBias` is the transcript display line a selection row
	 *  points at (rows above the transcript in the frame, plus the 1-based screen
	 *  row and the `maxScroll` convention). */
	contentBias?: number;
	/** Rows the scroll banner takes from the window while scrolled up. The
	 *  content sits that many rows higher than the `maxScroll` convention, so a
	 *  selection offset gains them (see `selectionScrollOffset`). */
	scrolledBannerRows?: number;
	/** Absolute display-line positions, ordered oldest first. */
	rows?: readonly { id: string; start: number; height: number }[];
	/** Lazy plain-text accessor for all rendered transcript display lines so
	 *  multi-screen drag selections preserve lines that scrolled off the top. */
	getContentPlainLines?: () => readonly string[];
}

/** Preserve the message being read when rows above it reflow or change height.
 * Resolve against the supplied offset each time, so wheel/page navigation is
 * never overwritten by a stale saved anchor. Within a rewrapped message we
 * retain its display-line offset, clamped to its new height. */
export function anchoredScrollAfterLayout(
	scrollOffset: number,
	previous: TranscriptScrollLayout | undefined,
	current: TranscriptScrollLayout,
): number {
	if (isFollowing(scrollOffset)) return 0;
	if (!previous) return clampScroll(scrollOffset, current.maxScroll);
	const previousBanner = previous.scrolledBannerRows ?? 1;
	const currentBanner = current.scrolledBannerRows ?? 1;
	const top = previous.maxScroll - scrollOffset + previousBanner - 1;
	const oldRows = previous.rows;
	const newRows = current.rows;
	const index = oldRows?.findIndex((row) => top >= row.start && top < row.start + row.height) ?? -1;
	if (oldRows && newRows && index >= 0) {
		const old = oldRows[index]!;
		const sameIndex = newRows[index]?.id === old.id ? newRows[index] : undefined;
		const positions = sameIndex ? undefined : new Map(newRows.map((row) => [row.id, row]));
		const retained = sameIndex ?? positions?.get(old.id);
		if (retained) {
			const line = Math.min(top - old.start, Math.max(0, retained.height - 1));
			return clampScroll(current.maxScroll + currentBanner - 1 - retained.start - line, current.maxScroll);
		}
		// A trimmed/collapsed-away anchor cannot survive. Prefer the next
		// surviving message, then the previous one, instead of an unrelated line.
		for (let i = index + 1; i < oldRows.length; i++) {
			const next = positions?.get(oldRows[i]!.id);
			if (next) return clampScroll(current.maxScroll + currentBanner - 1 - next.start, current.maxScroll);
		}
		for (let i = index - 1; i >= 0; i--) {
			const prior = positions?.get(oldRows[i]!.id);
			if (prior) return clampScroll(current.maxScroll + currentBanner - 1 - prior.start, current.maxScroll);
		}
	}
	return clampScroll(anchoredScrollAfterGrowth(scrollOffset, previous.maxScroll, current.maxScroll) + currentBanner - previousBanner, current.maxScroll);
}

/** Clamp a desired offset to the reachable range for the current frame. */
export function clampScroll(scrollOffset: number, maxScroll: number): number {
	if (scrollOffset < 0) return 0;
	if (scrollOffset > maxScroll) return maxScroll;
	return scrollOffset;
}

/** PageUp/PageDown step: one viewport minus one row of overlap for continuity,
 *  matching long-session pager conventions (never a blind full-height jump). */
export function pageStep(viewportHeight: number): number {
	return Math.max(1, viewportHeight - 1);
}

/**
 * Re-point a selection's content row after the layout changed above it.
 *
 * A selection is stored as `screenRow + (maxScroll - scroll)`, i.e. a display
 * line counted from the TOP of the transcript. Anything that adds, trims or
 * rewraps lines above it (the first scroll-up lifting the bounded window and
 * revealing retired rows, memory trimming, a fold) moves the text without
 * moving that number, so the highlight slid onto other lines. Resolve the row
 * that owned the line by id and carry the line along with it, the same way
 * `anchoredScrollAfterLayout` keeps the reading position.
 */
export function shiftContentRow(
	contentRow: number,
	previous: TranscriptScrollLayout | undefined,
	current: TranscriptScrollLayout,
): number {
	const oldRows = previous?.rows;
	const newRows = current.rows;
	if (!previous || !oldRows || !newRows) return contentRow;
	const line = contentRow - (previous.contentBias ?? 0);
	const old = oldRows.find((row) => line >= row.start && line < row.start + row.height);
	if (!old) return contentRow;
	const retained = newRows.find((row) => row.id === old.id);
	if (!retained) return contentRow;
	const within = Math.min(line - old.start, Math.max(0, retained.height - 1));
	return retained.start + within + (current.contentBias ?? previous.contentBias ?? 0);
}

/** Rows scrolled off above the viewport, in the units a selection is anchored
 *  to: `maxScroll - scroll`, plus the banner rows that lift the content while
 *  the view is scrolled up. */
export function selectionScrollOffset(maxScroll: number, scroll: number, scrolledBannerRows = 0): number {
	return Math.max(0, maxScroll - scroll + (scroll > 0 ? scrolledBannerRows : 0));
}
