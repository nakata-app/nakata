#!/usr/bin/env bun
// Smoke test: the Bash tool's EXECUTION path (the most-used tool; its classifier
// is covered by smoke-permission, but spawn/capture/exit-code semantics were not).
// Deterministic: only instant, safe builtins/utilities (echo/exit/false/grep/pwd).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getShellInfoLine } from "../src/prompts/system.ts";
import { bashTool } from "../src/tools/bash.ts";
import {
	resolveProcessTreeKill,
	resolveShellCommand,
} from "../src/tools/shell.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { findExecutable } from "../src/utils/executable.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

async function run(cwd: string, command: unknown): Promise<{ c: string; err: boolean }> {
	const ctx: ToolContext = { cwd, env: {}, readFileState: new Map() };
	const r = await bashTool.execute(command === undefined ? {} : { command }, ctx);
	return { c: typeof r.content === "string" ? r.content : "", err: Boolean(r.isError) };
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-bash-"));
	try {
		{
			const win = resolveShellCommand("Write-Output SVELKA_WINDOWS_OK", "win32");
			check("Windows commands use native PowerShell", win.file === "powershell.exe");
			check("PowerShell starts without profiles or interactive prompts",
				win.args.includes("-NoProfile") && win.args.includes("-NonInteractive"));
			check("PowerShell receives the original command", win.args.at(-1)?.includes("Write-Output SVELKA_WINDOWS_OK") === true);
			check("Windows environment tells the model to use PowerShell syntax",
				getShellInfoLine("win32", undefined).includes("PowerShell") &&
				!getShellInfoLine("win32", undefined).includes("Unix shell syntax"));
			const kill = resolveProcessTreeKill(4242, "win32");
			check(
				"Windows cancellation kills the full spawned process tree",
				kill?.file === "taskkill.exe" &&
					kill.args.join(" ") === "/PID 4242 /T /F",
			);
		}
		{
			const unix = resolveShellCommand("echo SVELKA_UNIX_OK", "darwin");
			check("macOS/Linux commands keep using Bash", unix.file === "/bin/bash" && unix.args[0] === "-c");
		}
		{
			const bin = join(root, "windows-bin");
			const executable = join(bin, "mnemonics.CMD");
			await Bun.write(executable, "@echo off\r\n");
			check(
				"Windows executable lookup uses PATH/PATHEXT without blocking on `which`",
				findExecutable("mnemonics", {
					platform: "win32",
					pathValue: bin,
					pathExtValue: ".EXE;.CMD",
				}) === executable,
			);
			check(
				"missing executable returns null without spawning a process",
				findExecutable("missing", {
					platform: "win32",
					pathValue: bin,
					pathExtValue: ".EXE;.CMD",
				}) === null,
			);
		}

		check("empty/missing command errors", (await run(root, undefined)).err);

		{
			const { c, err } = await run(root, "echo HELLO_BASH");
			check("echo output is captured (exit 0)", !err && c.includes("HELLO_BASH"));
		}
		{
			// `exec 2>&1` merges stderr into stdout in order
			const { c, err } = await run(root, "echo TO_STDERR 1>&2");
			check("stderr is captured (merged via 2>&1)", !err && c.includes("TO_STDERR"));
		}
		{
			const { c, err } = await run(root, "exit 3");
			check("a non-zero exit is a real error with the code surfaced", err && c.includes("3"));
		}
		{
			const { err } = await run(root, "false");
			check("`false` (exit 1) is a real error by default semantics", err);
		}
		{
			// grep exit 1 = "no match" is NOT an error (command-specific semantics)
			const { err } = await run(root, "grep ZZ_NO_SUCH_PATTERN_QQ /dev/null");
			check("grep exit 1 (no match) is NOT treated as an error", !err);
		}
		{
			// The classifier interprets the LAST pipeline segment's command, not the
			// first. Above proved a bare grep; this proves the segment-split actually
			// reaches grep through a pipe. If lastCommandBaseName regressed to the
			// first command (echo, default semantics), this no-match exit 1 would be
			// wrongly flagged as an error and nothing else would catch it.
			const { err } = await run(root, "echo hello | grep ZZ_NO_SUCH_PATTERN_QQ");
			check("grep no-match through a pipe is classified by the last segment (not an error)", !err);
		}
		{
			// The grep family treats exit 1 (no match / false) as success but exit >= 2
			// as a REAL error. Only the exit-1 side was pinned; a regression that made
			// grep never error (or used the > rather than >= boundary) would hide real
			// failures. A missing file makes grep exit 2.
			const { c, err } = await run(root, "grep foo /nonexistent_qq_file_zz");
			check("grep exit 2 (real failure: missing file) IS an error", err && c.includes("Exit code 2"));
		}
		{
			// test/[ exit 1 means the condition is FALSE, a normal control-flow result,
			// not a failure. Zero coverage before; a regression to default semantics
			// would report every false predicate as an error.
			const { err } = await run(root, "test -f /nonexistent_qq_zz");
			check("test exit 1 (condition false) is NOT an error", !err);
		}
		{
			// diff exit 1 means the inputs DIFFER, the normal successful outcome of a
			// comparison, not a failure. Files live inside the hermetic root.
			const { err } = await run(root, "printf a > da.txt && printf b > db.txt && diff da.txt db.txt");
			check("diff exit 1 (files differ) is NOT an error", !err);
		}
		{
			// ctx.cwd is the working directory
			const { c, err } = await run(root, "pwd");
			check("command runs in ctx.cwd", !err && c.includes(basename(root)));
		}
		{
			// A timeout must say it TIMED OUT (with the duration) so the model knows
			// to raise the timeout / background it, not read a vague "aborted".
			const ctx: ToolContext = { cwd: root, env: {}, readFileState: new Map() };
			const r = await bashTool.execute({ command: "sleep 5", timeout: 300 }, ctx);
			const c = typeof r.content === "string" ? r.content : "";
			check("a timeout reports 'timed out' with the duration", Boolean(r.isError) && /timed out/i.test(c) && c.includes("300"));
			check("a timeout is not mislabelled 'aborted before completion'", !c.includes("aborted before completion"));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-bash: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
