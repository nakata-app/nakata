import { describe, expect, test } from "bun:test";
import { initialMouseDragState, type MouseDragState, type TranscriptRows } from "./mouse-handler.ts";
import type { TranscriptScrollLayout } from "./scroll-anchor.ts";
import { createScrollLayoutController } from "./scroll-layout-controller.ts";

function makeScrollHarness() {
	let transcriptScroll = 0;
	let lastMaxScroll = 50;
	let lastScrolledBannerRows = 0;
	let lastScrollLayout: TranscriptScrollLayout | undefined;
	let showAllLiftPending = false;
	const showAllTranscript = false;
	let unseenBaseline: Set<string> | null = null;
	let mouseDrag: MouseDragState = initialMouseDragState();
	let lastTranscriptRows: TranscriptRows | null = { first: 2, last: 20 };
	const showAllCalls: boolean[] = [];
	let renders = 0;

	const ctl = createScrollLayoutController({
		initialMaxScroll: 100_000,
		getTranscriptScroll: () => transcriptScroll,
		setTranscriptScrollValue: (next) => {
			transcriptScroll = next;
		},
		getLastMaxScroll: () => lastMaxScroll,
		setLastMaxScroll: (next) => {
			lastMaxScroll = next;
		},
		getLastScrolledBannerRows: () => lastScrolledBannerRows,
		setLastScrolledBannerRows: (rows) => {
			lastScrolledBannerRows = rows;
		},
		getLastScrollLayout: () => lastScrollLayout,
		setLastScrollLayout: (layout) => {
			lastScrollLayout = layout;
		},
		getShowAllLiftPending: () => showAllLiftPending,
		setShowAllLiftPending: (pending) => {
			showAllLiftPending = pending;
		},
		getShowAllTranscript: () => showAllTranscript,
		setUnseenBaseline: (baseline) => {
			unseenBaseline = baseline;
		},
		getMouseDrag: () => mouseDrag,
		setMouseDrag: (drag) => {
			mouseDrag = drag;
		},
		getLastTranscriptRows: () => lastTranscriptRows,
		turnState: {
			setShowAll: (on) => showAllCalls.push(on),
			snapshot: () => ({ rows: [{ id: "r1" }, { id: "r2" }] }) as never,
		},
		requestRender: () => {
			renders += 1;
		},
		scheduleMicrotask: (fn) => fn(),
	});

	return {
		ctl,
		state: {
			get transcriptScroll() {
				return transcriptScroll;
			},
			get lastMaxScroll() {
				return lastMaxScroll;
			},
			get showAllLiftPending() {
				return showAllLiftPending;
			},
			get unseenBaseline() {
				return unseenBaseline;
			},
			get mouseDrag() {
				return mouseDrag;
			},
			set mouseDrag(v: MouseDragState) {
				mouseDrag = v;
			},
			set lastTranscriptRows(v: TranscriptRows | null) {
				lastTranscriptRows = v;
			},
			showAllCalls,
			get renders() {
				return renders;
			},
		},
	};
}

describe("createScrollLayoutController", () => {
	test("setTranscriptScroll clamps, lifts showAll, captures unseenBaseline, and clears on return to 0", () => {
		const { ctl, state } = makeScrollHarness();
		try {
			ctl.setTranscriptScroll(999);
			expect(state.transcriptScroll).toBe(50);
			expect(state.showAllLiftPending).toBe(true);
			expect(state.showAllCalls).toEqual([true]);
			expect([...(state.unseenBaseline ?? [])]).toEqual(["r1", "r2"]);

			ctl.setTranscriptScroll(0);
			expect(state.transcriptScroll).toBe(0);
			expect(state.unseenBaseline).toBeNull();
			expect(state.showAllCalls).toEqual([true, false]);
		} finally {
			ctl.dispose();
		}
	});

	test("dragAutoScrollDirection detects top/bottom transcript edges and ignores drags outside transcript", () => {
		const { ctl, state } = makeScrollHarness();
		try {
			// Started inside transcript, pointer at row 1 -> +1 (older)
			state.mouseDrag = {
				...initialMouseDragState(),
				start: { row: 10, col: 1 },
				pointer: { row: 1, col: 1 },
				moved: true,
			};
			expect(ctl.dragAutoScrollDirection()).toBe(1);

			// Pointer below last transcript row -> -1 (newer)
			state.mouseDrag = { ...state.mouseDrag, pointer: { row: 22, col: 1 } };
			expect(ctl.dragAutoScrollDirection()).toBe(-1);

			// Drag started in composer (below row 20) -> 0
			state.mouseDrag = { ...state.mouseDrag, start: { row: 23, col: 1 } };
			expect(ctl.dragAutoScrollDirection()).toBe(0);
		} finally {
			ctl.dispose();
		}
	});

	test("handleLayout clamps transcriptScroll when content shrinks below current offset", () => {
		const { ctl, state } = makeScrollHarness();
		try {
			ctl.setTranscriptScroll(40);
			const settled = ctl.handleLayout({
				maxScroll: 12,
				rows: [],
			});
			expect(settled).toBe(12);
			expect(state.transcriptScroll).toBe(12);
			expect(state.showAllLiftPending).toBe(false);
		} finally {
			ctl.dispose();
		}
	});

	test("scrolling down to 0 during an active drag keeps showAll lifted so selection anchor does not break", () => {
		const { ctl, state } = makeScrollHarness();
		try {
			ctl.setTranscriptScroll(15);
			expect(state.showAllCalls).toEqual([true]);
			state.mouseDrag = {
				...initialMouseDragState(),
				start: { row: 4, col: 1 },
				pointer: { row: 22, col: 5 },
				contentAnchor: { row: 40, col: 1 },
				contentSpan: { from: 40, to: 55, fromCol: 1, toCol: 5 },
				moved: true,
			};
			ctl.setTranscriptScroll(0);
			expect(state.transcriptScroll).toBe(0);
			// Must NOT call setShowAll(false) while drag is active.
			expect(state.showAllCalls).toEqual([true]);
		} finally {
			ctl.dispose();
		}
	});
});
