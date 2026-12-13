import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { ansiVisibleWidth } from "./markdown.ts";
import { getTheme } from "./shared/theme.ts";
import { renderView } from "./view.ts";

const makeState = () => createTurnState({ maxRows: 4, maxLiveTextBytes: 1024 });
const plan = (state: ReturnType<typeof makeState>, id: string, done = false) => {
	state.apply({ type: "tool_start", id, name: "TodoWrite", planItems: [
		{ text: "Inspect animation", status: done ? "completed" : "in_progress" },
		{ text: "Verify binary", status: done ? "completed" : "pending" },
	] });
	state.apply({ type: "tool_finish", id, content: "ok", isError: false });
};
const frame = (state: ReturnType<typeof makeState>, height = 24, transcriptScroll = 0) => renderView({
	...state.snapshot(), input: "hello", cursor: 5, busy: false, modelName: "fixture", cwd: "/tmp", transcriptScroll,
}, { width: 72, height, theme: getTheme("amethyst") }).map(stripVTControlCharacters);

test("latest checklist stays above input after completion, transcript eviction and another turn", () => {
	const state = makeState();
	plan(state, "start");
	const initial = frame(state);
	for (let i = 0; i < 50; i++) state.apply({ type: "system", content: `Output ${i}`, isError: false });
	expect(state.snapshot().rows.some(row => row.planItems)).toBe(false);
	const busy = frame(state);
	expect(busy.findIndex(line => line.includes("Inspect animation"))).toBe(initial.findIndex(line => line.includes("Inspect animation")));
	expect(busy.join("\n")).toContain("⟦▸⟧ Inspect animation");
	plan(state, "done", true);
	state.apply({ type: "finish" });
	state.apply({ type: "user", content: "Next request" });
	for (let i = 0; i < 50; i++) state.apply({ type: "system", content: `Later ${i}`, isError: false });
	expect(frame(state).join("\n")).toContain("⟦✓⟧ Inspect animation");
	expect(frame(state).join("\n")).toContain("⟦✓⟧ Verify binary");
	expect(frame(state, 24, 10).join("\n")).toContain("⟦✓⟧ Verify binary");
	state.clear({ preserveSessionDiff: true });
	expect(frame(state).join("\n")).toContain("⟦✓⟧ Verify binary");
	state.clear();
	expect(frame(state).join("\n")).not.toContain("Inspect animation");
});

test("unpinCompletedPlan drops the card once every item is completed, leaves an open one alone", () => {
	const state = makeState();
	plan(state, "start"); // in_progress/pending items
	state.unpinCompletedPlan();
	expect(state.snapshot().pinnedPlan).toBeDefined();
	plan(state, "done", true); // same card, now all completed
	state.unpinCompletedPlan();
	// Unpinning only stops it floating above the input on scroll; the card
	// itself stays in the ordinary transcript history where it was emitted.
	expect(state.snapshot().pinnedPlan).toBeUndefined();
	expect(frame(state).join("\n")).toContain("⟦✓⟧ Inspect animation");
});

test("a visible plan renders once and snapshots cannot mutate pinned checklist items", () => {
	const state = makeState();
	plan(state, "start");
	expect(frame(state).join("\n").match(/Inspect animation/g)).toHaveLength(1);
	const snapshot = state.snapshot();
	expect(snapshot.pinnedPlan?.planItems).toHaveLength(2);
	snapshot.pinnedPlan!.planItems![0]!.text = "Changed outside state";
	expect(frame(state).join("\n")).toContain("Inspect animation");
});

test("small terminals retain input while a persistent plan is present", () => {
	const state = makeState();
	plan(state, "start");
	for (const height of [3, 8, 12]) {
		const lines = frame(state, height);
		expect(lines).toHaveLength(height);
		expect(lines.join("\n")).toContain("hello█");
	}
});

test("ten tasks fit a normal terminal and compact summaries respect narrow widths", () => {
	const state = makeState();
	state.apply({ type: "tool_start", id: "long-plan", name: "TodoWrite", planItems: Array.from({ length: 10 }, (_, i) => ({ text: `Task ${i + 1}`, status: "pending" })) });
	state.apply({ type: "tool_finish", id: "long-plan", content: "ok", isError: false });
	for (let i = 0; i < 50; i++) state.apply({ type: "system", content: `Output ${i}`, isError: false });
	expect(frame(state).join("\n")).toContain("⟦ ⟧ Task 10");
	const narrow = renderView({ ...state.snapshot(), input: "hello", cursor: 5, busy: false, modelName: "fixture", cwd: "/tmp" }, { width: 24, height: 12, theme: getTheme("amethyst") });
	expect(narrow.every(line => ansiVisibleWidth(line) <= 24)).toBe(true);
});
