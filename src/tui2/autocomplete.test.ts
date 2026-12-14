import { describe, expect, test } from "bun:test";
import { computeAutocomplete } from "./autocomplete.ts";

const COMMANDS = ["model", "clear", "diff", "help", "session"];

const listDir = (dir: string): string[] => {
	if (dir === "" || dir === "src") return ["a.ts", "b/", "c.tsx", "d.ts"];
	return [];
};

const ctx = (line: string, cursor = line.length) => ({
	line,
	cursor,
	commandNames: COMMANDS,
	listDir,
});

describe("slash command autocomplete", () => {
	test("partial slash token lists matching commands", () => {
		const r = computeAutocomplete(ctx("/mo"));
		expect(r.slashMenuOpen).toBe(true);
		expect(r.slashMatches).toEqual(["model"]);
		expect(r.menuOpen).toBe(true);
	});

	test("full command token closes the menu", () => {
		const r = computeAutocomplete(ctx("/model"));
		expect(r.slashMenuOpen).toBe(false);
		expect(r.menuOpen).toBe(false);
	});

	test("no matches leaves the menu closed", () => {
		const r = computeAutocomplete(ctx("/zzz"));
		expect(r.slashMenuOpen).toBe(false);
		expect(r.menuOpen).toBe(false);
	});

	test("plain text never opens a menu", () => {
		const r = computeAutocomplete(ctx("merhaba dünya"));
		expect(r.menuOpen).toBe(false);
	});
});

describe("mention file autocomplete", () => {
	test("mention prefix lists matching entries", () => {
		const r = computeAutocomplete(ctx("dosyaya bak @a", 14));
		expect(r.fileMenuOpen).toBe(true);
		expect(r.fileMatches).toEqual(["a.ts"]);
		expect(r.menuOpen).toBe(true);
	});

	test("mention with subdir resolves relative entries", () => {
		const r = computeAutocomplete(ctx("@src/a", 6));
		expect(r.mentionDir).toBe("src");
		expect(r.mentionPrefix).toBe("a");
		expect(r.fileMatches).toEqual(["a.ts"]);
	});

	test("mention inside a word does not open a menu", () => {
		const r = computeAutocomplete(ctx("merhaba@dunya", 13));
		expect(r.menuOpen).toBe(false);
	});

	test("exact single match closes the menu", () => {
		const exact = (dir: string): string[] => (dir === "" ? ["x"] : []);
		const r = computeAutocomplete({
			line: "@x",
			cursor: 2,
			commandNames: COMMANDS,
			listDir: exact,
		});
		expect(r.fileMatches).toEqual(["x"]);
		expect(r.fileMenuOpen).toBe(false);
	});
});
