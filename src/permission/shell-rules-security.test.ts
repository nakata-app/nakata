import { describe, expect, test } from "bun:test";
import {
	commandAllowedByRuleUnion,
	commandMatchesRuleForBehavior,
	deobfuscateShellWord,
	globMatch,
	isCompoundCommand,
	matchWildcardPattern,
	splitCommand,
	stripSafeWrappers,
} from "./shell-rules.ts";

describe("command splitting", () => {
	const cases: [string, string, string[]][] = [
		["an escaped double quote", String.raw`echo \" && printf next`, [String.raw`echo \"`, "printf next"]],
		["an escaped single quote", String.raw`echo \' ; printf next`, [String.raw`echo \'`, "printf next"]],
		["an escaped semicolon", String.raw`echo \; | cat`, [String.raw`echo \;`, "cat"]],
		["an escaped pipe", String.raw`echo \| && cat`, [String.raw`echo \|`, "cat"]],
		["an escaped ampersand", String.raw`echo \& && cat`, [String.raw`echo \&`, "cat"]],
		["a line continuation", "echo exam\\\nple; printf next", ["echo example", "printf next"]],
		["CR and CRLF", "echo one\recho two\r\necho three", ["echo one", "echo two", "echo three"]],
		["stdout append", "echo sample 1>> output; printf next", ["echo sample", "printf next"]],
		["stderr append", "echo sample 2>>output && printf next", ["echo sample", "printf next"]],
		["combined redirection", "echo sample &> output && printf next", ["echo sample", "printf next"]],
		["combined append", "echo sample &>>output && printf next", ["echo sample", "printf next"]],
		["clobber redirection", "echo sample >| output && printf next", ["echo sample", "printf next"]],
		["file descriptor duplication", "echo sample 2>&1 && printf next", ["echo sample", "printf next"]],
		["quoted filename", "echo sample > 'a file; with spaces' && printf next", ["echo sample", "printf next"]],
		["mixed quoted filename", 'echo sample > pre" file "post && printf next', ["echo sample", "printf next"]],
		["escaped filename space", String.raw`echo sample > a\ file && printf next`, ["echo sample", "printf next"]],
		["a trailing digit in an argument", "echo foo1>output && printf next", ["echo foo1", "printf next"]],
		["consecutive digits", "echo 22>output && printf next", ["echo 22", "printf next"]],
		["a quoted digit", "echo '2'>output && printf next", ["echo '2'", "printf next"]],
		["a separator immediately after a redirect", "echo sample >out&printf next", ["echo sample", "printf next"]],
		["quoted redirection text", "printf 'a > b & c'", ["printf 'a > b & c'"]],
		["a balanced substitution", 'echo "$(printf "%s" "$(printf text)")" && echo done', [
			'echo "$(printf "%s" "$(printf text)")"', "echo done",
		]],
		["a process-substitution word", "echo >(printf text) && echo done", ["echo >(printf text)", "echo done"]],
	];
	test.each(cases)("preserves command boundaries around %s", (_name, text, expected) => {
		expect(splitCommand(text)).toEqual(expected);
	});
});

describe("implicit approval", () => {
	test.each([
		["process input", "cat <(printf sample)"],
		["process output", "echo >(printf sample)"],
		["ANSI-C quoting", "printf $'sample'"],
		["a command substitution", "echo $(printf sample)"],
		["unmatched single quote", "echo 'sample"],
		["unmatched double quote", 'echo "sample'],
		["a dangling escape", "echo sample\\"],
		["NUL", "echo sam\0ple"],
		["CR", "echo sample\r"],
		["LF", "\necho sample"],
		["another control", "echo sample\x1b"],
		["a pipeline", "printf sample | cat"],
		["a background separator", "printf sample & echo sample"],
	])("requires explicit review for %s", (_name, text) => {
		expect(isCompoundCommand(text)).toBe(true);
		expect(commandMatchesRuleForBehavior("*", text, "allow")).toBe(false);
		expect(commandAllowedByRuleUnion(["*"], text, () => true)).toBe(false);
	});

	test("keeps a configured literal rule for a command list", () => {
		const command = "echo first && printf second";
		expect(commandMatchesRuleForBehavior(command, command, "allow")).toBe(true);
	});

	test("rejects NUL even when the literal rule is identical", () => {
		const command = "echo sam\0ple";
		expect(commandMatchesRuleForBehavior(command, command, "allow")).toBe(false);
	});

	test("allows a normal single command", () => {
		expect(commandMatchesRuleForBehavior("git:*", "git status", "allow")).toBe(true);
	});

	test("allows an overlapping union of explicit and preapproved commands", () => {
		expect(commandAllowedByRuleUnion(["git:*"], "git status && ls -la", (sub) => sub === "ls -la")).toBe(true);
	});

	test("requires approval for a missing union member", () => {
		expect(commandAllowedByRuleUnion(["git:*"], "git status && ls -la")).toBe(false);
	});

	test("allows recognized redirect modifiers without treating them as operators", () => {
		expect(commandMatchesRuleForBehavior("echo:*", "echo sample 2>&1", "allow")).toBe(true);
		expect(commandAllowedByRuleUnion(["echo:*"], "echo sample &>>output")).toBe(true);
	});
});

describe("wrapper normalization", () => {
	test.each(["'", '"'])("keeps multiline content inside %s quotes", (quote) => {
		const command = "printf " + quote + "first\n# literal\n\nlast" + quote;
		expect(stripSafeWrappers("# heading\nLANG=C timeout 1 " + command)).toBe(command);
	});

	test("ignores quotes in a leading comment line", () => {
		expect(stripSafeWrappers("# a 'quote\nnohup echo sample")).toBe("echo sample");
	});

	test("retains a quoted leading hash in an argument", () => {
		expect(stripSafeWrappers("nice -n 2 printf '# literal'")).toBe("printf '# literal'");
	});

	test("normalizes a bounded ANSI escape in an inert word", () => {
		expect(deobfuscateShellWord(String.raw`printf $'caf\u00e9'`)).toBe("printf café");
	});

	test.each(["deny", "ask"] as const)("%s recognizes a plain quoted interpreter command", (behavior) => {
		expect(commandMatchesRuleForBehavior("printf sample", "bash -c 'printf sample'", behavior)).toBe(true);
	});

	test.each(["sudo", "env"])("recognizes the first command after %s --", (wrapper) => {
		expect(commandMatchesRuleForBehavior("printf sample", wrapper + " -- printf sample", "ask")).toBe(true);
	});

	test("keeps a separator in an interpreter's quoted literal", () => {
		expect(commandMatchesRuleForBehavior("demo-tool:*", "sh -c \"printf 'label; demo-tool'\"", "deny")).toBe(false);
	});

	test("treats words after an interpreter option terminator as script arguments", () => {
		expect(commandMatchesRuleForBehavior("demo-tool:*", "bash -- script -c 'demo-tool'", "ask")).toBe(false);
	});
});

describe("shell wildcards", () => {
	test.each([
		["git *", "git", true],
		["git *", "git status", true],
		["git *", "gitk", false],
		["git **", "git", false],
		["git **", "git status", true],
		[String.raw`echo \*`, "echo *", true],
		[String.raw`echo \*`, "echo anything", false],
		[String.raw`echo \\*`, String.raw`echo \sample`, true],
		["echo ***red***blue***", "echo pale red and blue", true],
		["echo *red*blue", "echo blue red", false],
		["aa*aa", "aaa", false],
		["*", "a\nb", true],
	])("matches %s against %j with result %s", (pattern, command, expected) => {
		expect(matchWildcardPattern(pattern, command)).toBe(expected);
	});

	test("handles many wildcard fragments in a normal match", () => {
		const pattern = "prefix" + "*item".repeat(6) + "*suffix";
		const command = "prefix" + " item".repeat(6) + " suffix";
		const start = performance.now();
		expect(matchWildcardPattern(pattern, command)).toBe(true);
		expect(performance.now() - start).toBeLessThan(50);
	});
});

describe("path globs", () => {
	test.each([
		["/src/**", "/src", true],
		["/src/**", "/src/a/b/index.ts", true],
		["/src/**/index.ts", "/src/index.ts", true],
		["/src/**/index.ts", "/src/x/y/other.ts", false],
		["/src/**/doc/**/index.ts", "/src/a/doc/b/c/index.ts", true],
		["/src/*/doc", "/src/a/b/doc", false],
		["/src/[a-c].ts", "/src/b.ts", true],
		["/src/[!a-c].ts", "/src/b.ts", false],
		["/src/[!a-c].ts", "/src/d.ts", true],
		[String.raw`/src/[\]].ts`, "/src/].ts", true],
		[String.raw`/src/[\-a].ts`, "/src/-.ts", true],
		[String.raw`/src/literal\?.ts`, "/src/literal?.ts", true],
		["/src/file?.ts", "/src/file1.ts", true],
		["/src/[z-a]", "/src/z", false],
		[String.raw`/src/[\]`, "/src/a", false],
		["/src/[", "/src/[", false],
	])("matches %s against %s with result %s", (pattern, path, expected) => {
		expect(globMatch(pattern, path)).toBe(expected);
	});

	test("collapses consecutive recursive segments on a deep path", () => {
		const pattern = "/src/" + "**/".repeat(40) + "index.ts";
		const path = "/src/" + "dir/".repeat(40) + "index.ts";
		const start = performance.now();
		expect(globMatch(pattern, path)).toBe(true);
		expect(performance.now() - start).toBeLessThan(50);
	});
});
