import { expect, test } from "bun:test";
import { createEditorState, reduceEditorEvent } from "./editor-state.js";

test("starts empty with no active tab", () => {
	const state = createEditorState();

	expect(state.tabs).toEqual([]);
	expect(state.activePath).toBeNull();
	expect(state.dirty.size).toBe(0);
});

test("open adds a tab and activates it", () => {
	const state = reduceEditorEvent(createEditorState(), {
		type: "open",
		path: "src/a.ts",
		name: "a.ts",
	});

	expect(state.tabs).toEqual([{ path: "src/a.ts", name: "a.ts" }]);
	expect(state.activePath).toBe("src/a.ts");
});

test("opening the same path twice does not duplicate the tab", () => {
	let state = reduceEditorEvent(createEditorState(), {
		type: "open",
		path: "a.ts",
		name: "a.ts",
	});
	state = reduceEditorEvent(state, { type: "open", path: "a.ts", name: "a.ts" });

	expect(state.tabs).toEqual([{ path: "a.ts", name: "a.ts" }]);
});

test("activate switches the active tab without reordering", () => {
	let state = reduceEditorEvent(createEditorState(), {
		type: "open",
		path: "a.ts",
		name: "a.ts",
	});
	state = reduceEditorEvent(state, { type: "open", path: "b.ts", name: "b.ts" });
	state = reduceEditorEvent(state, { type: "activate", path: "a.ts" });

	expect(state.activePath).toBe("a.ts");
	expect(state.tabs.map((tab) => tab.path)).toEqual(["a.ts", "b.ts"]);
});

test("closing the active tab activates the neighbor to its right", () => {
	let state = reduceEditorEvent(createEditorState(), {
		type: "open",
		path: "a.ts",
		name: "a.ts",
	});
	state = reduceEditorEvent(state, { type: "open", path: "b.ts", name: "b.ts" });
	state = reduceEditorEvent(state, { type: "activate", path: "a.ts" });
	state = reduceEditorEvent(state, { type: "close", path: "a.ts" });

	expect(state.activePath).toBe("b.ts");
	expect(state.tabs.map((tab) => tab.path)).toEqual(["b.ts"]);
});

test("closing the last tab leaves the editor empty", () => {
	const state = reduceEditorEvent(createEditorState(), {
		type: "open",
		path: "a.ts",
		name: "a.ts",
	});
	const closed = reduceEditorEvent(state, { type: "close", path: "a.ts" });

	expect(closed.tabs).toEqual([]);
	expect(closed.activePath).toBeNull();
});

test("dirty and saved track unsaved edits per path", () => {
	let state = reduceEditorEvent(createEditorState(), {
		type: "open",
		path: "a.ts",
		name: "a.ts",
	});
	state = reduceEditorEvent(state, { type: "dirty", path: "a.ts" });

	expect(state.dirty.has("a.ts")).toBe(true);

	state = reduceEditorEvent(state, { type: "saved", path: "a.ts" });
	expect(state.dirty.has("a.ts")).toBe(false);
});

test("reduceEditorEvent never mutates the previous state", () => {
	const before = createEditorState();
	const after = reduceEditorEvent(before, {
		type: "open",
		path: "a.ts",
		name: "a.ts",
	});

	expect(before.tabs).toEqual([]);
	expect(after).not.toBe(before);
});
