import { afterEach, describe, expect, it } from "bun:test";
import { bashTool, unboundedRecursiveGrepViolation } from "./bash.ts";
import type { ToolContext } from "./types.ts";

const PREV_ALLOW = process.env.ALLOW_UNBOUNDED_GREP;

afterEach(() => {
	if (PREV_ALLOW === undefined) delete process.env.ALLOW_UNBOUNDED_GREP;
	else process.env.ALLOW_UNBOUNDED_GREP = PREV_ALLOW;
});

function ctx(): ToolContext {
	return { cwd: "/tmp", env: { HOME: "/Users/macmini" }, readFileState: new Map() };
}

describe("unboundedRecursiveGrepViolation", () => {
	it("catches the real 120s-timeout ~/.nakata recursive grep pattern", () => {
		expect(
			unboundedRecursiveGrepViolation(
				'grep -rniE "jamesgrany|jamesgran" ~/.nakata ~/AGENTS.md ~/Projects/*.md',
				"/Users/macmini",
			),
		).toEqual({ target: "~/.nakata" });
	});

	it("catches recursive grep across whole-home, state roots, globs, and filesystem root", () => {
		for (const cmd of [
			"grep -rli forme /Users/macmini",
			"grep -rn secret ~",
			"grep -rn secret ~/*",
			"grep -R token $HOME",
			"grep --recursive foo ${HOME}/.svelka",
			"grep -rn foo ~/.nakata/*",
			"grep -rn foo /Users/macmini/.nakata/*",
			"egrep -rn bar /Users/macmini/.claude",
			"grep -rn baz ~/Projects",
			"grep -rn baz ~/Projects/*",
			"grep -rn qux /",
			"grep -rn qux /*",
			"grep -rn -e foo -e bar ~/.nakata",
		]) {
			expect(unboundedRecursiveGrepViolation(cmd, "/Users/macmini"), cmd).not.toBeNull();
		}
	});

	it("allows narrowed subdirectories, filtered globs, pruned greps, and non-recursive greps", () => {
		for (const cmd of [
			'grep -rniE "jamesgrany|jamesgran" ~/.nakata/memory ~/AGENTS.md',
			'grep -rniE "jamesgrany|jamesgran" ~/.nakata/memory/* ~/Projects/*.md',
			'grep -rn "foo" ~/Projects/svelka-work/src',
			'grep -rniE --exclude-dir=projects "jamesgran" ~/.nakata',
			'grep -rn --include="*.md" "jamesgran" ~/.nakata',
			'grep -i "jamesgran" ~/.nakata/MEMORY.md',
			'rg -i "jamesgran" ~/.nakata',
		]) {
			expect(unboundedRecursiveGrepViolation(cmd, "/Users/macmini"), cmd).toBeNull();
		}
	});

	it("supports ALLOW_UNBOUNDED_GREP=1 inline or via env", () => {
		expect(
			unboundedRecursiveGrepViolation(
				'ALLOW_UNBOUNDED_GREP=1 grep -rn "foo" ~/.nakata',
				"/Users/macmini",
			),
		).toBeNull();
		process.env.ALLOW_UNBOUNDED_GREP = "1";
		expect(
			unboundedRecursiveGrepViolation('grep -rn "foo" ~/.nakata', "/Users/macmini"),
		).toBeNull();
	});

	it("refuses immediately in bashTool.execute instead of timing out at 120s", async () => {
		const started = performance.now();
		const res = await bashTool.execute(
			{ command: 'grep -rniE "jamesgrany|jamesgran" ~/.nakata ~/AGENTS.md ~/Projects/*.md' },
			ctx(),
		);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(res.isError).toBe(true);
		expect(res.content).toContain("Refusing unbounded recursive grep");
		expect(res.content).toContain("~/.nakata");
		expect(res.content).toContain("Grep tool");
	});
});
