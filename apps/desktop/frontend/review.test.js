import { expect, test } from "bun:test";
import {
	createReviewState,
	reviewAccept,
	reviewAfter,
	reviewBefore,
	reviewClear,
	reviewReject,
	reviewUndo,
	reviewable,
} from "./review.js";

test("reviewBefore records content and keeps the first snapshot", () => {
	let state = createReviewState();
	state = reviewBefore(state, "src/a.ts", "old");
	state = reviewBefore(state, "src/a.ts", "newer");
	expect(state.get("src/a.ts").before).toBe("old");
});

test("reviewAfter records post-run content", () => {
	let state = createReviewState();
	state = reviewBefore(state, "src/a.ts", "old");
	state = reviewAfter(state, "src/a.ts", "new");
	expect(state.get("src/a.ts")).toEqual({
		path: "src/a.ts",
		before: "old",
		after: "new",
		status: "pending",
	});
});

test("reviewable requires both snapshots and a difference", () => {
	let state = createReviewState();
	expect(reviewable(state, "src/a.ts")).toBe(false);
	state = reviewBefore(state, "src/a.ts", "old");
	expect(reviewable(state, "src/a.ts")).toBe(false);
	state = reviewAfter(state, "src/a.ts", "old");
	expect(reviewable(state, "src/a.ts")).toBe(false);
	state = reviewAfter(state, "src/a.ts", "new");
	expect(reviewable(state, "src/a.ts")).toBe(true);
});

test("accept/reject/undo flip status without touching snapshots", () => {
	let state = createReviewState();
	state = reviewBefore(state, "src/a.ts", "old");
	state = reviewAfter(state, "src/a.ts", "new");
	state = reviewAccept(state, "src/a.ts");
	expect(state.get("src/a.ts").status).toBe("accepted");
	expect(state.get("src/a.ts").before).toBe("old");
	state = reviewUndo(state, "src/a.ts");
	expect(state.get("src/a.ts").status).toBe("pending");
	state = reviewReject(state, "src/a.ts");
	expect(state.get("src/a.ts").status).toBe("rejected");
});

test("deciding on an unknown file returns the same map", () => {
	const state = createReviewState();
	expect(reviewAccept(state, "nope.ts")).toBe(state);
});

test("reducers never mutate the previous map", () => {
	let state = createReviewState();
	state = reviewBefore(state, "a.ts", "old");
	const before = state;
	state = reviewAfter(state, "a.ts", "new");
	expect(state).not.toBe(before);
	expect(before.get("a.ts").after).toBeNull();
});

test("reviewClear drops all files", () => {
	let state = createReviewState();
	state = reviewBefore(state, "a.ts", "old");
	state = reviewAfter(state, "a.ts", "new");
	const cleared = reviewClear(state);
	expect(cleared.size).toBe(0);
	expect(state.size).toBe(1);
});
