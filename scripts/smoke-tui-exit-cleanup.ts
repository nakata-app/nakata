#!/usr/bin/env bun
// Smoke test for TUI2 exit-path cleanup parity (src/tui2/entry.ts).
//
// BUG THIS GUARDS AGAINST: every voluntary/forced exit path (SIGINT, SIGTERM,
// stdin EOF, the process "exit" event, and a double Ctrl+C press) calls
// cleanup() + runtime.shutdown() BEFORE process.exit(0) — cleanup() restores
// the terminal's mouse-tracking/bracketed-paste escape sequences, stops the
// background `wire listen` child process (stopWireListener()), and tears down
// PTT/WhatsApp/background-exit listeners. The `case "quit":` key action
// (Ctrl+D on an empty input line) called process.exit(0) directly and skipped
// all of it, leaving a detached wire-listener child alive and the terminal's
// mouse/paste modes uncorrected for whatever program uses the tty next.
//
// This is a source-level structural check (entry.ts's ~6000-line dispatcher
// closure calls process.exit() directly and isn't unit-testable without a
// real PTY), matching the existing convention of smoke-tui-command-routing.ts
// for invariants over this same file.

import { readFileSync } from "node:fs";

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

function main(): void {
	const source = readFileSync("src/tui2/entry.ts", "utf8");

	// Every `process.exit(` call site in the interactive key-dispatch section
	// must be preceded (within a small window) by cleanup() unless it is
	// itself inside cleanup()'s own body or a startup-time hard failure with
	// nothing to clean up yet (e.g. missing credentials before the TUI mounts).
	// Rather than parse the AST, anchor on the specific known-good exit sites
	// and assert the one known-risky site (quit) matches their shape.
	const quitBlockMatch = source.match(/case "quit":\n([\s\S]*?)\n\t\t\t\tbreak;/);
	check("case \"quit\" exit block exists", quitBlockMatch !== null);
	const quitBlock = quitBlockMatch?.[1] ?? "";
	check("quit calls cleanup() before exiting", /cleanup\(\);/.test(quitBlock));
	check("quit calls runtime.shutdown() before exiting", /runtime\.shutdown\(\);/.test(quitBlock));
	check("quit still exits the process", /process\.exit\(0\);/.test(quitBlock));
	// Ordering: cleanup()/shutdown() must run BEFORE process.exit, not after
	// (code after process.exit() in the same synchronous block never runs).
	check(
		"quit's cleanup() runs before process.exit (not dead code after it)",
		(() => {
			const cleanupAt = quitBlock.indexOf("cleanup();");
			const exitAt = quitBlock.indexOf("process.exit(0);");
			return cleanupAt >= 0 && exitAt >= 0 && cleanupAt < exitAt;
		})(),
	);

	// The ctrl-c exit path is the reference implementation this test
	// holds `quit` to the same standard as; assert it still does the same
	// three things, so a future refactor of one path is caught if the other
	// silently drifts. Single Ctrl+C exits the session (user decision,
	// 2026-12-05); the guard/double-press flow was removed with it.
	const ctrlCBlockMatch = source.match(/case "ctrl-c": \{\n([\s\S]*?)\n\t\t\t\tbreak;/);
	check("case \"ctrl-c\" exit block exists", ctrlCBlockMatch !== null);
	const ctrlCBlock = ctrlCBlockMatch?.[1] ?? "";
	check("ctrl-c calls cleanup() before exiting", /cleanup\(\);/.test(ctrlCBlock));
	check("ctrl-c calls runtime.shutdown() before exiting", /runtime\.shutdown\(\);/.test(ctrlCBlock));

	// cleanup() itself must still stop the wire listener and restore terminal
	// modes — the two concrete symptoms a skipped cleanup() call produces.
	const cleanupFnMatch = source.match(/const cleanup = \(\) => \{([\s\S]*?)\n\t\};/);
	check("cleanup() function exists", cleanupFnMatch !== null);
	const cleanupFn = cleanupFnMatch?.[1] ?? "";
	check("cleanup() stops the wire listener child process", /stopWireListener\(\);/.test(cleanupFn));
	check(
		"cleanup() restores terminal mouse/paste modes",
		/writeSync\(process\.stdout\.fd, exitSeq \+ PASTE_MODE_EXIT\)/.test(cleanupFn),
	);

	console.error(`\nsmoke-tui-exit-cleanup: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
