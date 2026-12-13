import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	maybePrintHelpAndExit,
	maybePrintVersionAndExit,
	maybeRunBestOfNAndExit,
	resolvePrompt,
	runWatchdogStartupGuards,
} from "./headless-bootstrap.ts";

class ExitSignal extends Error {
	constructor(public readonly code: number) {
		super(`exit(${code})`);
	}
}

const throwExit = (code: number): never => {
	throw new ExitSignal(code);
};

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("headless-bootstrap", () => {
	test("resolvePrompt reads -p/--print, falls back to piped stdin, and exits cleanly on TTY with no prompt", () => {
		expect(resolvePrompt({ argv: ["-p", "hello world"], stdinIsTTY: true })).toBe("hello world");
		expect(
			resolvePrompt({
				argv: ["--ask-stdin", "-p", "-leading-dash"],
				stdinIsTTY: true,
			}),
		).toBe("-leading-dash");
		expect(
			resolvePrompt({
				argv: [],
				stdinIsTTY: false,
				readStdin: () => "  piped prompt  \n",
			}),
		).toBe("piped prompt");

		const errChunks: string[] = [];
		let exitCode: number | undefined;
		try {
			resolvePrompt({
				argv: [],
				stdinIsTTY: true,
				writeStderr: (c) => errChunks.push(c),
				exit: throwExit,
			});
		} catch (e) {
			if (e instanceof ExitSignal) exitCode = e.code;
		}
		expect(exitCode).toBe(1);
		expect(errChunks.join("")).toContain("no prompt supplied");

		const askErr: string[] = [];
		let askCode: number | undefined;
		try {
			resolvePrompt({
				argv: ["--ask-stdin"],
				stdinIsTTY: false,
				writeStderr: (c) => askErr.push(c),
				exit: throwExit,
			});
		} catch (e) {
			if (e instanceof ExitSignal) askCode = e.code;
		}
		expect(askCode).toBe(2);
		expect(askErr.join("")).toContain("--ask-stdin requires the prompt");
	});

	test("maybePrintHelpAndExit and maybePrintVersionAndExit only exit when flags are present", () => {
		const out: string[] = [];
		// No flags -> no output, no exit
		maybePrintHelpAndExit({ argv: ["-p", "hi"], writeStdout: (c) => out.push(c), exit: throwExit });
		maybePrintVersionAndExit({ argv: ["-p", "hi"], writeStdout: (c) => out.push(c), exit: throwExit });
		expect(out).toHaveLength(0);

		let helpExit: number | undefined;
		try {
			maybePrintHelpAndExit({ argv: ["--help"], writeStdout: (c) => out.push(c), exit: throwExit });
		} catch (e) {
			if (e instanceof ExitSignal) helpExit = e.code;
		}
		expect(helpExit).toBe(0);
		expect(out.join("")).toContain("nakata");

		const verOut: string[] = [];
		let verExit: number | undefined;
		try {
			maybePrintVersionAndExit({ argv: ["-v"], writeStdout: (c) => verOut.push(c), exit: throwExit });
		} catch (e) {
			if (e instanceof ExitSignal) verExit = e.code;
		}
		expect(verExit).toBe(0);
		expect(verOut.join("")).toMatch(/^nakata /);
	});

	test("runWatchdogStartupGuards stands down for live TUI and tears down cron on DONE handoff", () => {
		// Non-watchdog -> no-op
		runWatchdogStartupGuards({ env: {}, exit: throwExit });

		// Watchdog with live TUI -> stands down with exit 0
		const liveStderr: string[] = [];
		let liveExit: number | undefined;
		try {
			runWatchdogStartupGuards({
				env: { SVELKA_WATCHDOG: "1" },
				checkTuiAlive: () => true,
				writeStderr: (c) => liveStderr.push(c),
				exit: throwExit,
			});
		} catch (e) {
			if (e instanceof ExitSignal) liveExit = e.code;
		}
		expect(liveExit).toBe(0);
		expect(liveStderr.join("")).toContain("standing down");

		// Watchdog with dead TUI + DONE checkpoint -> removes cron and exits 0
		const dir = mkdtempSync(join(tmpdir(), "nakata-watchdog-"));
		tempDirs.push(dir);
		mkdirSync(join(dir, ".svelka"), { recursive: true });
		writeFileSync(join(dir, ".svelka", "loop-checkpoint.md"), "status:\nDONE\n");
		let cronRemoved = 0;
		const doneStderr: string[] = [];
		let doneExit: number | undefined;
		try {
			runWatchdogStartupGuards({
				env: { SVELKA_WATCHDOG: "1" },
				cwd: dir,
				checkTuiAlive: () => false,
				removeCron: () => {
					cronRemoved += 1;
				},
				writeStderr: (c) => doneStderr.push(c),
				exit: throwExit,
			});
		} catch (e) {
			if (e instanceof ExitSignal) doneExit = e.code;
		}
		expect(doneExit).toBe(0);
		expect(cronRemoved).toBe(1);
		expect(doneStderr.join("")).toContain("DONE");
	});

	test("maybeRunBestOfNAndExit rejects incompatible --auto-resume and stream-json flags", async () => {
		// Null bestOfN -> no-op
		await maybeRunBestOfNAndExit({
			bestOfN: null,
			autoResumeEnabled: true,
			outputFormat: "stream-json",
			prompt: "hi",
			exit: throwExit,
		});

		const autoErr: string[] = [];
		let autoExit: number | undefined;
		try {
			await maybeRunBestOfNAndExit({
				bestOfN: 2,
				autoResumeEnabled: true,
				outputFormat: "text",
				prompt: "hi",
				writeStderr: (c) => autoErr.push(c),
				exit: throwExit,
			});
		} catch (e) {
			if (e instanceof ExitSignal) autoExit = e.code;
		}
		expect(autoExit).toBe(2);
		expect(autoErr.join("")).toContain("--auto-resume");

		const streamErr: string[] = [];
		let streamExit: number | undefined;
		try {
			await maybeRunBestOfNAndExit({
				bestOfN: 2,
				autoResumeEnabled: false,
				outputFormat: "stream-json",
				prompt: "hi",
				writeStderr: (c) => streamErr.push(c),
				exit: throwExit,
			});
		} catch (e) {
			if (e instanceof ExitSignal) streamExit = e.code;
		}
		expect(streamExit).toBe(2);
		expect(streamErr.join("")).toContain("stream-json");
	});
});
