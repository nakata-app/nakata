import { describe, expect, test } from "bun:test";
import { checkPermission } from "./engine.ts";
import {
	isExternalWriteBash,
	isFilesystemEditBashAllowed,
	isInspectionBashForTurnAuthority,
	isReadOnlyBashCommand,
} from "./shell-classifier.ts";

// These fixtures go only to the classifier. No test launches a shell or client.
describe("read-only shell classification", () => {
	const denied: [string, string][] = [
		["find with a double-quoted action", 'find . "-exec" sample +'],
		["find with a single-quoted action", "find . '-delete'"],
		["find with an escaped action", "find . \\-okdir sample +"],
		["find with concatenated token fragments", 'find . -"exec"dir sample +'],
		["find with a formatted-output action", 'find . "-fprintf" output %p'],
		["find with an action after --", 'find -- . "-fprint0" output'],
		["find with a dynamic predicate", "find . $predicate"],
		["rg with a quoted preprocessor option", 'rg "--pre" fixture needle .'],
		["rg with an attached preprocessor value", "rg '--pre=fixture' needle ."],
		["rg with an escaped prefix", "rg \\--pre-glob sample needle ."],
		[
			"rg with an attached hostname binary option",
			'rg "--hostname-bin=fixture" needle .',
		],
		["rg with a dynamic option", 'rg "$option" needle .'],
		["less with a short log flag", "less -o out README.md"],
		["less with a bundled log flag", "less -NOout README.md"],
		["less with a long log flag", 'less "--LOG-FILE=out" README.md'],
		["more with a quoted log flag", 'more "--log-file" out README.md'],
		["history writing history", "history -w"],
		["history clearing history", "history '-c'"],
		["history with a bundled mutation flag", "history \\-np"],
		["date with a setting flag", 'date "-s" sample'],
		["date with an attached setting value", 'date "--set=sample"'],
		["date with a BSD clock operand", "date 01010101"],
		["hostname with a positional operand", "hostname sample-host"],
		["hostname with a filename option", "hostname -F fixture"],
		["set with a named option", "set -o errexit"],
		["set with positional parameters", "set -- sample"],
		["set with a short option", "set -e"],
		["set with an empty positional parameter", "set ''"],
	];
	for (const [name, command] of denied) {
		test(`rejects ${name}`, () => {
			expect(isReadOnlyBashCommand(command)).toBe(false);
			expect(isFilesystemEditBashAllowed(command)).toBe(false);
		});
	}

	for (const command of [
		'find . -name "*.ts" -print',
		"find . -name '\\*.ts' -print",
		'rg "needle" src/',
		'rg "-n" "needle with spaces" src/',
		"less README.md",
		"more README.md",
		"history",
		"history 10",
		"hostname",
		"hostname -f",
		"hostname -I",
		"date",
		"date -u '+%Y-%m-%d'",
		"set",
		"ls *.ts",
	]) {
		test(`retains ${command}`, () => {
			expect(isReadOnlyBashCommand(command)).toBe(true);
			expect(isFilesystemEditBashAllowed(command)).toBe(true);
		});
	}

	const malformed = [
		["NUL", "ls\0"],
		["C1 control character", "echo a\u0085b"],
		["ASCII tab", "ls\t-la"],
		["Unicode line separator", "echo a\u2028b"],
		["Unicode paragraph separator", "echo a\u2029b"],
		["ANSI-C quoting", "echo $'first\\nsecond'"],
		["unmatched single quote", "rg 'needle"],
		["unmatched double quote", 'mkdir "output'],
		["dangling backslash", "echo word\\"],
	];
	for (const [name, command] of malformed) {
		test(`fails closed on ${name}`, () => {
			expect(isReadOnlyBashCommand(command)).toBe(false);
			expect(isFilesystemEditBashAllowed(command)).toBe(false);
		});
	}

	test("does not treat a double-quoted literal backslash as an unquoted escape", () => {
		expect(isReadOnlyBashCommand('rg "\\--pre" src/')).toBe(true);
	});

	test("the inspection helper applies the same guards to a wrapped command", () => {
		const command = 'time rg "--pre" fixture needle .';
		expect(isInspectionBashForTurnAuthority(command)).toBe(false);
	});

	test("plan permission does not approve the quoted action", () => {
		const result = checkPermission(
			"Bash",
			{ command: 'find . "-delete"' },
			{ mode: "plan" },
			{ cwd: "/tmp" },
		);
		expect(result.behavior).not.toBe("allow");
	});
});

describe("filesystem edit classification", () => {
	const denied: [string, string][] = [
		["substitution with an execution modifier", "sed 's/a/b/e' f"],
		["expression with an addressed execution command", "sed -e '1e sample' f"],
		["script-file option", "sed '-f' fixture.sed f"],
		["abbreviated GNU script-file option", "sed --fi=fixture.sed f"],
		["script-file long option", "sed '--file=fixture.sed' f"],
		["addressed write", "sed '1w output' f"],
		["uppercase write", "sed 'W output' f"],
		["external read", "sed 'r fixture' f"],
		["uppercase external read", "sed 'R fixture' f"],
		["substitution with a write modifier", "sed 's/a/b/w output' f"],
		["semicolon-separated command", "sed 's/a/b/g;e' f"],
		["in-place mode with an execution modifier", "sed --in-place 's/a/b/e' f"],
		[
			"escaped expression option with an unsafe script",
			"sed \\-e '1e sample' f",
		],
		["later option after an operand", "sed 's/a/b/' f -f fixture.sed"],
		[
			"ambiguous bare in-place suffix and BSD script",
			"sed -i 's/a/b/' '1w output' f",
		],
		["wildcard suffix", "sed '-i*' 's/a/b/' f"],
		["unmatched quote", "sed -i 's/a/b/ file.ts"],
		["control character", "sed -i 's/a/b/\u2028' file.ts"],
		["dynamic expression", 'sed -e "$expression" file.ts'],
	];
	for (const [name, command] of denied) {
		test(`rejects sed with ${name}`, () => {
			expect(isFilesystemEditBashAllowed(command)).toBe(false);
		});
	}

	for (const command of [
		"sed -i 's/foo/bar/g' file.ts",
		"sed -i.bak 's/old/new/' a.txt",
		"sed -i '' 's/foo/bar/' file.ts",
		"sed --in-place=.bak 's/old/new/' a.txt",
		"sed -e '1s#old#new#' -e '2d' file.ts",
		"sed -i.bak 's/a\\/b/c\\/d/g' file.ts",
		"mkdir output",
		"mv a b",
		"cp a b",
	]) {
		test(`retains ${command}`, () => {
			expect(isFilesystemEditBashAllowed(command)).toBe(true);
			expect(isReadOnlyBashCommand(command)).toBe(false);
		});
	}

	test("acceptEdits requires approval for an unsafe sed expression", () => {
		const result = checkPermission(
			"Bash",
			{ command: "sed 's/a/b/e' f" },
			{ mode: "acceptEdits" },
			{ cwd: "/tmp" },
		);
		expect(result.behavior).toBe("ask");
	});
});

describe("external write classification", () => {
	const URL = "https://example.invalid";
	for (const flags of [
		'"-d" a=b',
		'"-X" POST',
		'"--data=x"',
		"\\-d a=b",
		"'-X' PATCH",
		"-XDELETE",
		"-K body.cfg",
		"-Kbody.cfg",
		"-sSKbody.cfg",
		'"--config=body.cfg"',
		'\\--config "body file.cfg"',
	]) {
		test(`classifies curl ${flags} as external write`, () => {
			expect(isExternalWriteBash(`curl ${flags} ${URL}`)).toBe(true);
		});
	}

	for (const flags of [
		"-sS",
		'"-X" GET',
		"--request=HEAD",
		'-A "client dFTK"',
		"-Aagent",
		"-k",
	]) {
		test(`keeps curl ${flags} read-only`, () => {
			expect(isExternalWriteBash(`curl ${flags} ${URL}`)).toBe(false);
		});
	}

	test("preserves a literal GET URL with a query string", () => {
		expect(isExternalWriteBash(`curl -sS ${URL}/?q=sample`)).toBe(false);
	});

	test("checks a quoted shell wrapper payload", () => {
		expect(isExternalWriteBash(`bash -c \'curl "-X" POST ${URL}'`)).toBe(
			true,
		);
		expect(isExternalWriteBash(`bash -c \'curl "-X" GET ${URL}'`)).toBe(
			false,
		);
	});

	test("checks a later command in a compound statement", () => {
		expect(isExternalWriteBash(`printf ready && curl '-d' a=b ${URL}`)).toBe(
			true,
		);
	});

	test("external-write detection takes precedence over generic Bash approval", () => {
		const result = checkPermission(
			"Bash",
			{ command: `curl "--config=body.cfg" ${URL}` },
			{ mode: "default", allow: ["Bash"] },
			{ cwd: "/tmp" },
		);
		expect(result.behavior).toBe("ask");
	});
});
