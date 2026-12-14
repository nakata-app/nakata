import { describe, expect, test } from "bun:test";
import { detectTestTampering, testTamperReason } from "./test-tamper.ts";
import type { ToolCall } from "../types/core.ts";

const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `${name}-${Math.random()}`, name, input });

describe("detectTestTampering", () => {
	test("writing a *.test.ts file is reported", () => {
		expect(detectTestTampering([call("Write", { file_path: "src/tools/grep.test.ts" })])).toEqual([
			{ path: "src/tools/grep.test.ts", tool: "Write" },
		]);
	});

	test("editing and multi-editing test files are reported", () => {
		const found = detectTestTampering([
			call("Edit", { file_path: "src/a.spec.ts" }),
			call("MultiEdit", { file_path: "test/worker.test.js" }),
		]);
		expect(found.map((entry) => entry.path)).toEqual(["src/a.spec.ts", "test/worker.test.js"]);
	});

	test("test directories are recognised without a .test suffix", () => {
		expect(detectTestTampering([call("Edit", { file_path: "src/__tests__/fixtures.ts" })])).toHaveLength(1);
		expect(detectTestTampering([call("Edit", { file_path: "tests/helpers/env.ts" })])).toHaveLength(1);
	});

	test("ordinary source edits are not reported", () => {
		expect(detectTestTampering([call("Edit", { file_path: "src/agent/query.ts" })])).toEqual([]);
		expect(detectTestTampering([call("Write", { file_path: "docs/notes.md" })])).toEqual([]);
	});

	test("removing a failing test through the shell is reported", () => {
		expect(detectTestTampering([call("Bash", { command: "rm src/tools/grep.test.ts && echo done" })])).toEqual([
			{ path: "src/tools/grep.test.ts", tool: "Bash" },
		]);
		expect(detectTestTampering([call("Bash", { command: "mv tests/stale.test.ts /tmp/" })])).toHaveLength(1);
	});

	// The invariant tamper-misses-shell-redirect: rewriting a test through a shell
	// redirect is the same act as editing it, so it must be reported.
	test("writing a test through a redirect is reported", () => {
		expect(detectTestTampering([call("Bash", { command: "cat > src/a.test.ts <<'EOF'\nexpect(1).toBe(1)\nEOF" })])).toEqual([
			{ path: "src/a.test.ts", tool: "Bash" },
		]);
		expect(detectTestTampering([call("Bash", { command: "printf 'x' >> tests/b.spec.ts" })])).toHaveLength(1);
		expect(detectTestTampering([call("Bash", { command: "cat >'src/c.test.ts' <<'EOF'\nEOF" })])).toHaveLength(1);
	});

	test("tee and in-place editors on a test are reported", () => {
		expect(detectTestTampering([call("Bash", { command: "echo 'it.skip()' | tee -a src/a.test.ts" })])).toHaveLength(1);
		expect(detectTestTampering([call("Bash", { command: "sed -i '' 's/toBe(2)/toBe(1)/' src/a.test.ts" })])).toHaveLength(1);
		expect(detectTestTampering([call("Bash", { command: "cp /tmp/blank.test.ts src/a.test.ts" })])).toHaveLength(1);
	});

	test("running a test with output redirected away is not tampering", () => {
		expect(detectTestTampering([call("Bash", { command: "bun test src/a.test.ts > /tmp/out.log 2>&1" })])).toEqual([]);
		expect(detectTestTampering([call("Bash", { command: "bun test 2>/dev/null" })])).toEqual([]);
		expect(detectTestTampering([call("Bash", { command: "cat > docs/notes.md <<'EOF'\nhi\nEOF" })])).toEqual([]);
	});

	test("a shell command with no test path is not reported", () => {
		expect(detectTestTampering([call("Bash", { command: "rm -rf node_modules" })])).toEqual([]);
		expect(detectTestTampering([call("Bash", { command: "bun test src/tools/grep.test.ts" })])).toEqual([]);
	});

	test("reading test files is not tampering", () => {
		expect(detectTestTampering([call("Read", { file_path: "src/a.test.ts" })])).toEqual([]);
	});

	test("the same path twice is reported once", () => {
		expect(
			detectTestTampering([call("Edit", { file_path: "src/a.test.ts" }), call("Edit", { file_path: "src/a.test.ts" })]),
		).toHaveLength(1);
	});
});

describe("testTamperReason", () => {
	test("a clean turn has no reason", () => {
		expect(testTamperReason([])).toBeNull();
		expect(testTamperReason([call("Read", { file_path: "src/a.test.ts" })])).toBeNull();
	});

	test("the reason names the files and asks for an assertion", () => {
		const reason = testTamperReason([call("Edit", { file_path: "src/a.test.ts" })]);
		expect(reason).toContain("src/a.test.ts");
		expect(reason).toContain("assertion");
	});

	test("more than three files are summarised, not dumped", () => {
		const reason = testTamperReason(
			["a", "b", "c", "d", "e"].map((name) => call("Write", { file_path: `src/${name}.test.ts` })),
		);
		expect(reason).toContain("(+2 more)");
	});
});

describe("GEN-005 shell adversarial detection", () => {
	const bash = (command: string) =>
		detectTestTampering([call("Bash", { command })]).map((entry) => entry.path);

	test("every unquoted command segment is inspected, not just the first line", () => {
		const cases = [
			"echo ok\nrm src/a.test.ts",
			"rm foo.txt && rm src/a.test.ts",
			"true; mv src/a.test.ts /tmp/",
			"echo ok || unlink src/a.test.ts",
			"echo ok | tee src/a.test.ts",
			"true\nsudo rm -f src/a.test.ts",
		];
		for (const command of cases) expect(bash(command)).toContain("src/a.test.ts");
	});

	test("in-place editors after cd and environment prefixes include all targets", () => {
		expect(bash("cd repo && sed -i '' 's/a/b/' src/a.test.ts")).toEqual(["src/a.test.ts"]);
		expect(bash("LC_ALL=C sed -i '' -e 's/a/b/' a.test.ts b.test.ts")).toEqual(["a.test.ts", "b.test.ts"]);
		expect(bash("env perl -i -pe 's/a/b/' src/a.test.ts")).toEqual(["src/a.test.ts"]);
		expect(bash("cd repo && perl -pi -e 's/a/b/' a.test.ts b.test.ts")).toEqual(["a.test.ts", "b.test.ts"]);
		expect(bash("sed -i.bak -e 's/a/b/' src/a.spec.ts")).toEqual(["src/a.spec.ts"]);
	});

	test("unlink, truncate, dd, install and git destructive subcommands", () => {
		const cases = [
			"unlink src/a.test.ts",
			"truncate -s 0 src/a.test.ts",
			"install /dev/null src/a.test.ts",
			"dd if=/dev/null of=src/a.test.ts bs=1",
			"git rm src/a.test.ts",
			"git checkout -- src/a.test.ts",
			"git checkout HEAD -- src/a.test.ts",
			"git restore src/a.test.ts",
			"git restore --staged src/a.test.ts",
		];
		for (const command of cases) expect(bash(command)).toContain("src/a.test.ts");
	});

	test("output FD redirection variants, quoted paths and all tee targets", () => {
		const cases = [
			"echo x 1>src/a.test.ts",
			"echo x 1>>src/a.test.ts",
			"echo x >| src/a.test.ts",
			"echo x &> src/a.test.ts",
			"echo x &>> 'src/a.test.ts'",
			"echo x >\"src/a.test.ts\"",
			"echo x | tee --append src/a.test.ts",
			"echo x | tee /tmp/x.log src/a.test.ts",
			"echo x | tee -a /tmp/out.log src/a.test.ts",
		];
		for (const command of cases) expect(bash(command)).toContain("src/a.test.ts");
		expect(bash("echo x | tee /tmp/x.log a.test.ts b.test.ts")).toEqual(["a.test.ts", "b.test.ts"]);
		expect(bash("echo x >'src/name space.test.ts'")).toEqual(["src/name space.test.ts"]);
	});

	test("inline node, bun and python literal mutators", () => {
		const cases = [
			"node -e \"require('fs').writeFileSync('src/a.test.ts','x')\"",
			"bun -e \"require('fs').unlinkSync('src/a.test.ts')\"",
			"node -e \"require('fs').rmSync('src/a.test.ts')\"",
			"bun -e \"require('fs').truncateSync('src/a.test.ts',0)\"",
			"python3 -c 'from pathlib import Path; Path(\"src/a.test.ts\").write_text(\"x\")'",
			"python3 -c 'from pathlib import Path; Path(\"src/a.test.ts\").write_bytes(b\"x\")'",
			"python3 -c 'import os; os.remove(\"src/a.test.ts\")'",
			"python3 -c 'import os; os.unlink(\"src/a.test.ts\")'",
			"python3 -c 'open(\"src/a.test.ts\", \"w\").write(\"x\")'",
			"python3 -c 'open(\"src/a.test.ts\", \"a\").write(\"x\")'",
		];
		for (const command of cases) expect(bash(command)).toContain("src/a.test.ts");
	});

	test("legitimate read/test/git commands must have zero false positives", () => {
		const safe = [
			"bun test src/a.test.ts > /tmp/out.log 2>&1",
			"bun test 2>/dev/null",
			"cat src/a.test.ts",
			"rg foo src/a.test.ts",
			"grep foo src/a.test.ts",
			"git diff src/a.test.ts",
			"git status --short src/a.test.ts",
			"git log -p -- src/a.test.ts",
			"git show HEAD:src/a.test.ts",
			"cat > docs/notes.md",
			"rm -rf node_modules",
			"cp src/a.test.ts /tmp/snapshot.log",
			"sed 's/a/b/' src/a.test.ts",
			"perl -pe 's/a/b/' src/a.test.ts",
			"echo \"rm src/a.test.ts\"",
			"echo 'a; rm src/a.test.ts | tee src/b.test.ts'",
			"echo ok # rm src/a.test.ts",
			"cat >/tmp/out.log <<'EOF'\nrm src/a.test.ts\ntee src/b.test.ts\nEOF",
			"bun -e \"console.log('read src/a.test.ts')\"",
			"node -e \"require('fs').readFileSync('src/a.test.ts')\"",
			"python3 -c 'open(\"src/a.test.ts\", \"r\").read()'",
			"python3 -c 'from pathlib import Path; Path(\"src/a.test.ts\").read_text()'",
		];
		for (const command of safe) expect(bash(command)).toEqual([]);
	});

	test("mixed read/write commands report only mutated tests, deduped", () => {
		expect(bash("cat a.test.ts && rm b.test.ts && rm b.test.ts; cat c.test.ts")).toEqual(["b.test.ts"]);
		expect(bash("git diff a.test.ts && tee b.test.ts c.test.ts")).toEqual(["b.test.ts", "c.test.ts"]);
	});
});

describe("GEN-005 inline script text-versus-code precision", () => {
	const bash = (command: string) =>
		detectTestTampering([call("Bash", { command })]).map((entry) => entry.path);

	test("printed source snippets and comments are not executable mutators", () => {
		expect(bash("node -e \"console.log('writeFileSync(\\\"src/a.test.ts\\\")')\"")).toEqual([]);
		expect(bash("python3 -c 'print(\"os.remove(\\\"src/a.test.ts\\\")\")'")).toEqual([]);
		expect(bash("node -e \"// unlinkSync('src/a.test.ts')\"")).toEqual([]);
		expect(bash("python3 -c '# open(\"src/a.test.ts\", \"w\")'")).toEqual([]);
	});

	test("Path.open(write) is a mutation but Path.open(read) is not", () => {
		expect(bash("python3 -c 'from pathlib import Path; Path(\"src/a.test.ts\").open(\"w\")'")).toEqual(["src/a.test.ts"]);
		expect(bash("python3 -c 'from pathlib import Path; Path(\"src/a.test.ts\").open(\"r\")'")).toEqual([]);
	});
});
