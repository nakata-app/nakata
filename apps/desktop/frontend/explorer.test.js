import { expect, test } from "bun:test";
import {
	baseName,
	createExplorerState,
	joinPath,
	setChildren,
	sortEntries,
	toggleDir,
} from "./explorer.js";

test("sortEntries puts directories first, then files, case-insensitive", () => {
	const entries = [
		{ name: "z.txt", isDir: false },
		{ name: "Alpha", isDir: true },
		{ name: "beta", isDir: true },
		{ name: "Gem.txt", isDir: false },
	];

	const sorted = sortEntries(entries).map((entry) => entry.name);

	expect(sorted).toEqual(["Alpha", "beta", "Gem.txt", "z.txt"]);
});

test("joinPath appends without duplicating slashes", () => {
	expect(joinPath("", "a.ts")).toBe("a.ts");
	expect(joinPath("src", "a.ts")).toBe("src/a.ts");
	expect(joinPath("src/", "a.ts")).toBe("src/a.ts");
});

test("baseName returns the final path segment", () => {
	expect(baseName("src/deep/a.ts")).toBe("a.ts");
	expect(baseName("a.ts")).toBe("a.ts");
});

test("toggleDir expands with children, then collapses keeping the cache", () => {
	let state = createExplorerState("~");
	const entries = [{ name: "a.ts", isDir: false }];
	state = toggleDir(state, "src", entries);

	expect(state.expanded.has("src")).toBe(true);
	expect(state.children.get("src")).toBe(entries);

	state = toggleDir(state, "src");
	expect(state.expanded.has("src")).toBe(false);
	expect(state.children.get("src")).toBe(entries); // cache kept
});

test("expanding without entries expands but does not cache", () => {
	let state = createExplorerState("~");
	state = toggleDir(state, "src");

	expect(state.expanded.has("src")).toBe(true);
	expect(state.children.has("src")).toBe(false);
});

test("setChildren records the root listing without expanding", () => {
	let state = createExplorerState("~");
	const entries = [{ name: "a.ts", isDir: false }];
	state = setChildren(state, "~", entries);

	expect(state.children.get("~")).toBe(entries);
	expect(state.expanded.size).toBe(0);
});

test("createExplorerState starts clean", () => {
	const state = createExplorerState("~");

	expect(state.root).toBe("~");
	expect(state.children.size).toBe(0);
	expect(state.expanded.size).toBe(0);
	expect(state.error).toBeNull();
});
