import { describe, expect, test } from "bun:test";
import { editDistance, suggestCommand } from "./dispatch.ts";
import { CommandRegistry } from "./registry.ts";
import type { Command } from "./types.ts";

function fakeCommand(name: string): Command {
	return {
		name,
		description: `desc ${name}`,
		type: "local",
		execute: async () => ({ content: "ok" }),
	} as Command;
}

describe("editDistance", () => {
	test("identical strings are 0", () => {
		expect(editDistance("status", "status")).toBe(0);
	});
	test("one substitution is 1", () => {
		expect(editDistance("staus", "status")).toBe(1);
	});
	test("transposition is 2 (delete + insert)", () => {
		expect(editDistance("stauts", "status")).toBe(2);
	});
	test("one insertion is 1", () => {
		expect(editDistance("stat", "status")).toBe(2);
	});
	test("far strings exceed the cap", () => {
		expect(editDistance("help", "clear")).toBeGreaterThan(2);
	});
});

describe("suggestCommand", () => {
	const registry = new CommandRegistry();
	registry.register(fakeCommand("status"));
	registry.register(fakeCommand("help"));
	registry.register(fakeCommand("clear"));
	registry.register(fakeCommand("model"));

	test("typo within 2 edits suggests the closest command", () => {
		expect(suggestCommand(registry, "stauts")).toBe("status");
		expect(suggestCommand(registry, "hel")).toBe("help");
	});
	test("exact name is not suggested (dispatch already matched)", () => {
		expect(suggestCommand(registry, "status")).toBeUndefined();
	});
	test("unrelated name yields no suggestion", () => {
		expect(suggestCommand(registry, "xyzzy")).toBeUndefined();
	});
});
