import { describe, expect, test } from "bun:test";
import { handleMouseEvent, initialMouseDragState, type MouseDragState } from "./mouse-handler.ts";

const press = (row: number, col: number) => ({
	kind: "mouse" as const,
	button: 0,
	action: "press" as const,
	row,
	col,
	sequence: "",
});
const motion = (row: number, col: number) => ({
	kind: "mouse" as const,
	button: 0x20,
	action: "press" as const,
	row,
	col,
	sequence: "",
});
const wheelUp = (row: number, col: number) => ({
	kind: "mouse" as const,
	button: 0x40,
	action: "press" as const,
	row,
	col,
	sequence: "",
});
const release = (row: number, col: number) => ({
	kind: "mouse" as const,
	button: 0,
	action: "release" as const,
	row,
	col,
	sequence: "",
});
const fullDeps = (plainLines: string[]) => ({
	width: 80,
	plainLines,
	scrollOffsetRows: 0,
	transcriptRows: { first: 1, last: plainLines.length },
	overlayOpen: false,
	fullTracking: true,
	copyOnSelect: false,
});

describe("wheel tick while a drag is in progress", () => {
	test("the scroll effect scrolls the view without growing the selection", () => {
		const frame = ["one", "two", "three", "four", "five"];
		const d = fullDeps(frame);
		let state: MouseDragState = handleMouseEvent(initialMouseDragState(), press(3, 1), d).state;
		state = handleMouseEvent(state, motion(3, 6), d).state;
		const spanBefore = state.contentSpan;
		// Wheel-up tick mid-drag: handler emits a scroll effect; entry applies it
		// with markDragMoved alone (no retargetDragToPointer), so the span stays.
		const r = handleMouseEvent(state, wheelUp(1, 1), d);
		expect(r.effects).toEqual([{ type: "scroll", delta: 1 }]);
		// Handler itself never mutates the drag on wheel ticks.
		expect(r.state.contentSpan).toEqual(spanBefore);
		// After the release, the copied span is exactly the pre-wheel selection.
		const done = handleMouseEvent(state, release(3, 6), d);
		const copy = done.effects.find((e) => e.type === "copy");
		// copyOnSelect=false here, so no copy effect; just assert the span survived.
		expect(done.state.held).toEqual(spanBefore);
		expect(copy).toBeUndefined();
	});
});
