#!/usr/bin/env bun
// Smoke test for src/utils/execFileNoThrow.ts.
// execFileNoThrow is a node:child_process shim ink uses for small external commands
// (tmux query, pbcopy/wl-copy clipboard writers via stdin). 0 coverage before this.
// Pins the contract: it NEVER throws/rejects, captures stdout+stderr, returns the
// real exit code, pipes options.input to stdin, and reports spawn/abort failures as
// code 1 + an error string. Uses only POSIX tools (echo/cat/sh) already required by
// the test host. The ENOENT and already-aborted paths were probed to resolve in
// <15ms (no hang) before being committed.

import { execFileNoThrow } from "../src/utils/execFileNoThrow.ts";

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

async function main(): Promise<void> {
	// ── success: stdout captured, code 0, no error ───────────────────────────────
	const echo = await execFileNoThrow("echo", ["hello"]);
	check("echo: stdout captured", echo.stdout.trim() === "hello");
	check("echo: exit code is 0", echo.code === 0);
	check("echo: no error on success", echo.error === undefined);
	check("echo: stderr empty on success", echo.stderr === "");

	// ── stdin: options.input is piped to the child ───────────────────────────────
	const cat = await execFileNoThrow("cat", [], { input: "piped-data" });
	check("cat: options.input is piped to stdin and echoed back", cat.stdout === "piped-data");
	check("cat: exit code is 0 with piped input", cat.code === 0);

	// ── stderr capture, stdout/stderr kept separate ──────────────────────────────
	const errOnly = await execFileNoThrow("sh", ["-c", "printf oops 1>&2"]);
	check("stderr is captured separately", errOnly.stderr === "oops");
	check("stdout stays empty when only stderr is written", errOnly.stdout === "");
	check("a command writing only to stderr still exits 0", errOnly.code === 0);

	// ── nonzero exit code is surfaced verbatim (not coerced) ─────────────────────
	const exit7 = await execFileNoThrow("sh", ["-c", "exit 7"]);
	check("a nonzero exit code is returned verbatim (7)", exit7.code === 7);
	check("a clean nonzero exit has no error string", exit7.error === undefined);

	// ── both streams in one run ──────────────────────────────────────────────────
	const both = await execFileNoThrow("sh", ["-c", "printf out; printf err 1>&2; exit 2"]);
	check("mixed run: stdout captured", both.stdout === "out");
	check("mixed run: stderr captured", both.stderr === "err");
	check("mixed run: exit code 2", both.code === 2);

	// ── spawn failure (ENOENT): resolves as code 1 + error, never throws ─────────
	const enoent = await execFileNoThrow("svelka-no-such-bin-zzz", []);
	check("a missing binary resolves (does not throw)", typeof enoent.code === "number");
	check("a missing binary reports code 1", enoent.code === 1);
	check("a missing binary reports an error string", typeof enoent.error === "string" && enoent.error.length > 0);

	// ── already-aborted signal: resolves fast as code 1 + error ──────────────────
	const ac = new AbortController();
	ac.abort();
	const aborted = await execFileNoThrow("sleep", ["5"], { abortSignal: ac.signal });
	check("an already-aborted signal yields code 1", aborted.code === 1);
	check("an aborted run reports an error string", typeof aborted.error === "string" && aborted.error!.length > 0);

	// A process killed by the `timeout` option is terminated with a SIGNAL, so 'close'
	// fires with a null exit code, which `code ?? 0` coalesces to 0. This is a distinct
	// branch from the abort 'error' path above and a contract worth nailing: a timed-out
	// command reports code 0 with NO error string (it looks "successful"), so a caller
	// bounding a command with `timeout` cannot tell timeout from success via code alone.
	// sleep 5 vs an 80ms timeout leaves a wide margin, so the kill is deterministic.
	const timedOut = await execFileNoThrow("sleep", ["5"], { timeout: 80 });
	check("a timeout-killed process closes with null code, coalesced to 0", timedOut.code === 0);
	check("a timeout-killed process reports no error string (signal-close, not an error event)", timedOut.error === undefined);

	console.error(`\nsmoke-exec-file: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
