// Transcript scroll anchoring, drag-edge auto-scrolling, and layout reflow
// reconciliation extracted from src/tui2/entry.ts.

import type { TurnState } from "../interactive-core/turn-state.ts";
import {
	type MouseDragState,
	remapDragContent,
	retargetDragToPointer,
	type TranscriptRows,
} from "./mouse-handler.ts";
import {
	anchoredScrollAfterLayout,
	isFollowing,
	selectionScrollOffset,
	shiftContentRow,
	type TranscriptScrollLayout,
} from "./scroll-anchor.ts";

export interface ScrollLayoutControllerDeps {
	initialMaxScroll: number;
	getTranscriptScroll: () => number;
	setTranscriptScrollValue: (next: number) => void;
	getLastMaxScroll: () => number;
	setLastMaxScroll: (next: number) => void;
	getLastScrolledBannerRows: () => number;
	setLastScrolledBannerRows: (rows: number) => void;
	getLastScrollLayout: () => TranscriptScrollLayout | undefined;
	setLastScrollLayout: (layout: TranscriptScrollLayout | undefined) => void;
	getShowAllLiftPending: () => boolean;
	setShowAllLiftPending: (pending: boolean) => void;
	getShowAllTranscript: () => boolean;
	setUnseenBaseline: (baseline: Set<string> | null) => void;
	getMouseDrag: () => MouseDragState;
	setMouseDrag: (drag: MouseDragState) => void;
	getLastTranscriptRows: () => TranscriptRows | null;
	turnState: Pick<TurnState, "setShowAll" | "snapshot">;
	requestRender: () => void;
	scheduleMicrotask?: (fn: () => void) => void;
}

/**
 * Own transcript scroll clamping, bounded-window showAll lifting, drag-edge
 * auto-scroll timing, and layout reflow anchoring in one cohesive controller.
 */
export function createScrollLayoutController(deps: ScrollLayoutControllerDeps) {
	let dragAutoScrollTimer: ReturnType<typeof setInterval> | null = null;
	const enqueueMicrotask = deps.scheduleMicrotask ?? queueMicrotask;

	const setTranscriptScroll = (next: number): void => {
		const clamped = Math.max(0, Math.min(next, deps.getLastMaxScroll()));
		const current = deps.getTranscriptScroll();
		if (clamped === current) return;
		const wasFollowing = current === 0;
		deps.setTranscriptScrollValue(clamped);
		// Lift the bounded window BEFORE capturing the baseline: snapshot() only
		// prepends the retired-row backlog once showAll is on, and that backlog is
		// old history, not new messages.
		if (!deps.getShowAllTranscript()) {
			const lift = clamped > 0;
			const drag = deps.getMouseDrag();
			const preserveShowAll = !lift && (drag.start !== null || drag.held !== null);
			if (!preserveShowAll) {
				deps.turnState.setShowAll(lift);
				if (lift && wasFollowing) deps.setShowAllLiftPending(true);
			}
		}
		if (clamped === 0) {
			deps.setUnseenBaseline(null);
		} else if (wasFollowing) {
			deps.setUnseenBaseline(new Set(deps.turnState.snapshot().rows.map((row) => row.id)));
		}
	};

	const dragAutoScrollDirection = (): number => {
		const { start, pointer, moved } = deps.getMouseDrag();
		const rows = deps.getLastTranscriptRows();
		if (!start || !pointer || !moved || !rows) return 0;
		if (start.row < rows.first || start.row > rows.last) return 0;
		// Row 1 counts as the top edge even when the transcript starts there: a
		// pointer dragged out of the window is reported clamped to row 1.
		if (pointer.row < rows.first || pointer.row === 1) return 1;
		if (pointer.row > rows.last) return -1;
		return 0;
	};

	const updateDragAutoScroll = (): void => {
		if (dragAutoScrollDirection() === 0) {
			if (dragAutoScrollTimer) clearInterval(dragAutoScrollTimer);
			dragAutoScrollTimer = null;
			return;
		}
		if (dragAutoScrollTimer) return;
		dragAutoScrollTimer = setInterval(() => {
			const direction = dragAutoScrollDirection();
			if (direction === 0) {
				updateDragAutoScroll();
				return;
			}
			const before = deps.getTranscriptScroll();
			setTranscriptScroll(before + direction);
			const after = deps.getTranscriptScroll();
			const drag = deps.getMouseDrag();
			const retargeted = retargetDragToPointer(
				drag,
				selectionScrollOffset(
					deps.getLastMaxScroll(),
					after,
					deps.getLastScrolledBannerRows(),
				),
				deps.getLastTranscriptRows(),
			);
			if (after === before && retargeted === drag) return;
			deps.setMouseDrag(retargeted);
			deps.requestRender();
		}, 40);
		dragAutoScrollTimer.unref?.();
	};

	const handleLayout = (layout: TranscriptScrollLayout): number => {
		const { maxScroll } = layout;
		const bannerRows = layout.scrolledBannerRows ?? 0;
		deps.setLastScrolledBannerRows(bannerRows);
		const prevMax = deps.getLastMaxScroll();
		deps.setLastMaxScroll(maxScroll);
		const prevLayout = deps.getLastScrollLayout();

		let scroll = deps.getTranscriptScroll();
		if (
			!isFollowing(scroll) &&
			prevMax !== deps.initialMaxScroll &&
			!deps.getShowAllLiftPending()
		) {
			scroll = anchoredScrollAfterLayout(scroll, prevLayout, layout);
			deps.setTranscriptScrollValue(scroll);
			if (!deps.getShowAllTranscript()) {
				const d = deps.getMouseDrag();
				if (scroll > 0 || (d.start === null && d.held === null)) {
					deps.turnState.setShowAll(scroll > 0);
				}
			}
		}
		let drag = deps.getMouseDrag();
		if ((drag.contentSpan || drag.held) && prevLayout) {
			drag = remapDragContent(drag, (row) => shiftContentRow(row, prevLayout, layout));
			deps.setMouseDrag(drag);
		}
		deps.setShowAllLiftPending(false);
		deps.setLastScrollLayout(layout);

		if (scroll > maxScroll) {
			scroll = maxScroll;
			deps.setTranscriptScrollValue(scroll);
			if (!deps.getShowAllTranscript()) deps.turnState.setShowAll(scroll > 0);
		}

		const retargeted = retargetDragToPointer(
			drag,
			selectionScrollOffset(maxScroll, scroll, bannerRows),
			deps.getLastTranscriptRows(),
		);
		if (retargeted !== drag) {
			deps.setMouseDrag(retargeted);
			enqueueMicrotask(() => deps.requestRender());
		}
		return scroll;
	};

	const dispose = (): void => {
		if (dragAutoScrollTimer) {
			clearInterval(dragAutoScrollTimer);
			dragAutoScrollTimer = null;
		}
	};

	return {
		setTranscriptScroll,
		dragAutoScrollDirection,
		updateDragAutoScroll,
		handleLayout,
		dispose,
	};
}
