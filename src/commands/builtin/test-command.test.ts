import { describe, expect, test } from "bun:test";
import { summarizeTestOutput } from "./test.ts";

describe("summarizeTestOutput", () => {
	test("bun totals become one summary line", () => {
		const out = [
			" 30 pass",
			" 2 fail",
			" 82 expect() calls",
			"Ran 32 tests across 2 files. [952.00ms]",
		].join("\n");
		expect(summarizeTestOutput(out)).toBe("Summary: 30 pass, 2 fail across 2 files (32 tests)");
	});

	test("nonzero skip is included, zero skip is omitted", () => {
		const withSkip = " 3897 pass\n 9 skip\n 0 fail\nRan 3906 tests across 629 files. [147.33s]";
		expect(summarizeTestOutput(withSkip)).toBe(
			"Summary: 3897 pass, 0 fail, 9 skip across 629 files (3906 tests)",
		);
		const noSkip = " 33 pass\n 0 fail\nRan 33 tests across 2 files. [692.00ms]";
		expect(summarizeTestOutput(noSkip)).toBe("Summary: 33 pass, 0 fail across 2 files (33 tests)");
	});

	test("smoke battery totals are picked up", () => {
		const out = "  ✓ smoke-auth.ts  36 passed, 0 failed (8071ms)\n274/274 suites passed.\n";
		expect(summarizeTestOutput(out)).toBe("Summary: smoke 274/274 suites");
	});

	test("failed suites are named", () => {
		const out = [
			"  ✗ smoke-tui-command-routing.ts   22 passed, 13 failed (205ms)",
			"273/274 suites passed.",
		].join("\n");
		expect(summarizeTestOutput(out)).toBe(
			"Summary: smoke 273/274 suites; failed: smoke-tui-command-routing.ts",
		);
	});

	test("last totals win when output has several", () => {
		const out = " 10 pass\n 0 fail\n 30 pass\n 2 fail\nRan 32 tests across 2 files.";
		expect(summarizeTestOutput(out)).toBe("Summary: 30 pass, 2 fail across 2 files (32 tests)");
	});

	test("unrecognized output returns null", () => {
		expect(summarizeTestOutput("Checked 601 files in 216ms. No fixes applied.\n")).toBeNull();
		expect(summarizeTestOutput("")).toBeNull();
	});
});
