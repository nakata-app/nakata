import { expect, test } from "bun:test";
import { unknownFlags, warnUnknownFlags } from "./headless-flags.ts";

test("a mistyped flag is reported", () => {
	expect(unknownFlags(["--max-ms", "4000"])).toEqual(["--max-ms"]);
});

test("a value is not mistaken for an unknown flag", () => {
	expect(unknownFlags(["--model", "gpt-5.5", "-p", "hi there"])).toEqual([]);
	expect(unknownFlags(["--append-system-prompt", "be concise", "--foo"])).toEqual(["--foo"]);
	expect(unknownFlags(["--input-format", "stream-json", "--output-format", "stream-json"])).toEqual([]);
	expect(unknownFlags(["--ask-stdin"])).toEqual([]);
	expect(unknownFlags(["--super-agent"])).toEqual([]);
});

test("known boolean and value flags all pass, and each value flag swallows its value", () => {
	expect(unknownFlags([
		"-p", "do it", "--lean", "--full", "--tui2", "--auto", "--max-turns", "3",
		"--permission-mode", "bypassPermissions", "--dangerously-skip-permissions",
		"--best-of-n", "4", "--best-of-n-keep", "--super-agent",
	])).toEqual([]);
	// Every value flag must consume its following token so the value is never
	// seen as a flag; a trailing --foo proves the value (not --foo) was consumed.
	for (const flag of [
		"--input-format", "--output-format", "--max-turns", "--max-time", "--append-system-prompt",
		"--json-schema", "--model", "--stop-auto-resume", "--permission-mode",
		"--allowedTools", "--disallowedTools", "--best-of-n", "--best-of-n-judge",
		"-p", "--print", "-r", "--resume",
	]) {
		expect(unknownFlags([flag, "someValue", "--foo"])).toEqual(["--foo"]);
	}
});

test("positional tokens and the bare - / -- markers are ignored", () => {
	expect(unknownFlags(["just a prompt", "-", "--"])).toEqual([]);
});

test("a dash-led token after a value flag is not swallowed as its value", () => {
	// The parsers reject a dash-led value, so --max-turns gets no value and -5
	// is a separate (unknown) token — matching the real parse.
	expect(unknownFlags(["--max-turns", "-5"])).toEqual(["-5"]);
});

test("multiple unknown flags are collected in order", () => {
	expect(unknownFlags(["--max-ms", "1", "--verbos", "--print", "x"])).toEqual(["--max-ms", "--verbos"]);
});

test("warnUnknownFlags writes one line only when there is an unknown flag", () => {
	const lines: string[] = [];
	warnUnknownFlags(["--model", "x", "--lean"], (s) => lines.push(s));
	expect(lines).toEqual([]);

	warnUnknownFlags(["--max-ms", "4000"], (s) => lines.push(s));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("--max-ms");
	expect(lines[0]).toContain("[warn]");
});
