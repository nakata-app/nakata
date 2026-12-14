import { describe, expect, test } from "bun:test";
import {
	formatRunOutcome,
	interpretCommandResult,
	resolveCommandTimeoutMs,
	stripEmptyLines,
	truncateOutput,
} from "./bash-format.ts";
import { bashTool } from "./bash.ts";
import type { ToolContext } from "./types.ts";

describe("bash-format helpers", () => {
	test("resolveCommandTimeoutMs ignores non-positive/non-finite timeouts and caps at max", () => {
		const def = resolveCommandTimeoutMs(undefined);
		expect(resolveCommandTimeoutMs(0)).toBe(def);
		expect(resolveCommandTimeoutMs(-100)).toBe(def);
		expect(resolveCommandTimeoutMs(Number.NaN)).toBe(def);
		expect(resolveCommandTimeoutMs(Number.POSITIVE_INFINITY)).toBe(def);
		expect(resolveCommandTimeoutMs(500)).toBe(500);
		expect(resolveCommandTimeoutMs(10_000_000)).toBeGreaterThanOrEqual(def);
	});

	test("truncateOutput avoids splitting surrogate pairs", () => {
		const emoji = "😀".repeat(20); // 40 code units
		const out = truncateOutput(emoji, 10);
		expect(out).not.toContain("\uFFFD");
		expect(out).toContain("output truncated");
	});

	test("stripEmptyLines keeps interior blanks and indentation while trimming outer blank lines", () => {
		expect(stripEmptyLines("\n  \n  first\n\n  second\n\t\n")).toBe("  first\n\n  second");
		expect(stripEmptyLines("   \n\t\n")).toBe("");
	});

	test("interpretCommandResult treats grep/diff/test/find exit 1 as non-error", () => {
		expect(interpretCommandResult("ls | grep foo", 1).isError).toBe(false);
		expect(interpretCommandResult("rg bar src", 2).isError).toBe(true);
		expect(interpretCommandResult("echo hi && false", 1).isError).toBe(true);
	});

	test("formatRunOutcome renders spawn errors, timeouts, cancellations, signals, and empty output", () => {
		expect(
			formatRunOutcome(
				"bad",
				{ stdout: "", stderr: "", code: null, signal: null, timedOut: false, spawnError: "ENOENT" },
				1000,
			),
		).toEqual({ content: "Error: failed to spawn command: ENOENT", isError: true });

		expect(
			formatRunOutcome(
				"sleep 10",
				{ stdout: "partial\n", stderr: "", code: null, signal: "SIGTERM", timedOut: true },
				1000,
			),
		).toEqual({
			content:
				"partial\n<error>Command timed out after 1000ms. Re-run with a higher timeout, run it in the background, or narrow the command so it finishes sooner.</error>",
			isError: true,
		});

		expect(
			formatRunOutcome(
				"sleep 10",
				{ stdout: "", stderr: "", code: null, signal: "SIGTERM", timedOut: false, aborted: true },
				1000,
			),
		).toEqual({
			content: "<error>Command was cancelled before completion.</error>",
			isError: true,
		});

		expect(
			formatRunOutcome("kill", { stdout: "", stderr: "", code: null, signal: "SIGKILL", timedOut: false }, 1000),
		).toEqual({ content: "Exit code signal SIGKILL", isError: true });

		expect(
			formatRunOutcome("true", { stdout: "\n", stderr: "", code: 0, signal: null, timedOut: false }, 1000),
		).toEqual({ content: "(no output)" });
	});
});

describe("bashTool backgroundSignal cleanup", () => {
	test("detaches backgroundSignal abort listener after normal completion", async () => {
		const ac = new AbortController();
		let live = 0;
		const proxy = {
			get aborted() {
				return ac.signal.aborted;
			},
			addEventListener(type: string, cb: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) {
				if (type === "abort") live++;
				ac.signal.addEventListener(type, cb, opts);
			},
			removeEventListener(type: string, cb: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) {
				if (type === "abort") live = Math.max(0, live - 1);
				ac.signal.removeEventListener(type, cb, opts);
			},
		} as unknown as AbortSignal;

		const ctx = {
			cwd: "/tmp",
			env: {},
			readFileState: new Map(),
			backgroundSignal: proxy,
		} as ToolContext;

		for (let i = 0; i < 4; i++) {
			const res = await bashTool.execute({ command: `echo ok-${i}`, run_in_background: false }, ctx);
			expect(res.isError).toBeUndefined();
			expect(String(res.content)).toContain(`ok-${i}`);
		}
		expect(live).toBe(0);
	});
});
