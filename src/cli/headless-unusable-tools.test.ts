import { expect, test } from "bun:test";
import { unusableToolNames } from "./headless-permissions.ts";

const names = ["Read", "Bash", "WebFetch", "Skill", "Edit"];

test("whole-tool deny rules hide the tool, content-scoped ones do not", () => {
	const flags = { deny: ["WebFetch", "Skill", "Bash(git push:*)"], allow: [], mode: undefined, onlyTools: undefined };
	expect([...unusableToolNames(names, flags)].sort()).toEqual(["Skill", "WebFetch"]);
});

test("--only-tools hides everything outside the list", () => {
	const flags = { deny: [], allow: [], mode: undefined, onlyTools: ["Read", "Edit"] };
	expect([...unusableToolNames(names, flags)].sort()).toEqual(["Bash", "Skill", "WebFetch"]);
});

test("no flags hide nothing", () => {
	expect(unusableToolNames(names, { deny: [], allow: [], mode: undefined, onlyTools: undefined }).size).toBe(0);
});
