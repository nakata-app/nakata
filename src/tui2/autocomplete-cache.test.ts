import { expect, test } from "bun:test";
import { computeAutocomplete } from "./autocomplete.ts";
import { createAutocompleteCache } from "./autocomplete-cache.ts";

test("same-time render burst reuses unchanged file completion", () => {
	let reads = 0;
	const listDir = () => { reads++; return ["tui2/", "interactive-core/"]; };
	const cache = createAutocompleteCache([], listDir, () => 0);
	for (let frame = 0; frame < 60; frame++) {
		const result = cache.compute("@tu", 3);
		expect(result.fileMatches).toEqual(["tui2/"]);
	}
	expect(reads).toBe(1);
});

test("60 frames spaced 48ms apart refresh files three times instead of sixty", () => {
	let now = 0;
	let baselineReads = 0;
	let cachedReads = 0;
	const commandNames: string[] = [];
	const baselineList = () => { baselineReads++; return ["tui2/"]; };
	const cache = createAutocompleteCache(commandNames, () => { cachedReads++; return ["tui2/"]; }, () => now);
	for (let frame = 0; frame < 60; frame++) {
		now = frame * 48;
		const baseline = computeAutocomplete({ line: "@tu", cursor: 3, commandNames, listDir: baselineList });
		expect(cache.compute("@tu", 3)).toEqual(baseline);
	}
	expect(baselineReads).toBe(60);
	expect(cachedReads).toBe(3);
});

test("input and cursor changes update file completion", () => {
	let reads = 0;
	const cache = createAutocompleteCache([], () => { reads++; return ["tui2/", "tools/"]; });
	expect(cache.compute("@tu", 3).fileMatches).toEqual(["tui2/"]);
	expect(cache.compute("@to", 3).fileMatches).toEqual(["tools/"]);
	expect(cache.compute("@to", 2).fileMatches).toEqual(["tui2/", "tools/"]);
	expect(reads).toBe(3);
});

test("tool completion invalidation sees newly created files immediately", () => {
	let files = ["old.ts"];
	const cache = createAutocompleteCache([], () => files, () => 0);
	expect(cache.compute("@", 1).fileMatches).toEqual(["old.ts"]);
	files = ["new.ts"];
	cache.invalidate();
	expect(cache.compute("@", 1).fileMatches).toEqual(["new.ts"]);
});

test("external file changes refresh after one second even with unchanged input", () => {
	let now = 0;
	let reads = 0;
	const cache = createAutocompleteCache([], () => { reads++; return [`file${reads}.ts`]; }, () => now);
	expect(cache.compute("@", 1).fileMatches).toEqual(["file1.ts"]);
	now = 999;
	expect(cache.compute("@", 1).fileMatches).toEqual(["file1.ts"]);
	now = 1000;
	expect(cache.compute("@", 1).fileMatches).toEqual(["file2.ts"]);
	expect(reads).toBe(2);
});
