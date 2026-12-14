#!/usr/bin/env bun
import { isolatedMemoryEnv } from "./isolated-memory-env.ts";
// PTY-driven lifecycle integration test for TUI2 (src/tui2/entry.ts).
//
// Source-structural checks (scripts/smoke-tui-exit-cleanup.ts) can only prove
// the RIGHT CODE is present at the right call site; they cannot catch a
// regression where cleanup() itself silently stops doing its job, or where
// wiring a new exit path forgets the pattern in a way string-matching can't
// see (see PASS 7's remaining-risk note). This test drives the REAL svelka
// binary under a real pseudo-terminal (via `expect`, present on macOS/most
// Linux dev boxes) and asserts:
//   - the startup picker actually renders (with the three inherited/persisted
//     skip env vars explicitly unset) and accepts a real keypress;
//   - for each of ctrl-d / single-ctrl-c / sigterm:
//       1. the process actually exits (no hang);
//       2. the terminal is left in a sane state (cursor shown, mouse tracking
//          off, alt-screen exited, bracketed paste off) — the exact escape
//          sequences cleanup() is responsible for;
//       3. no `wire listen` child process survives the parent's exit.
//
// KNOWN LIMITATION (documented, not worked around further): a stdin-EOF exit
// path (closing the pty master without a signal or keypress) was prototyped
// but is NOT included here. `expect`'s own `close -i $spawn_id` invalidates
// that spawn_id for any later `expect`/`wait` call in the SAME script
// ("spawn id exp5 not open"), and a manual kill(-0)-polling workaround
// produced a false "still alive" reading even after the target process was
// independently confirmed gone via `ps`. This is an artifact of how `expect`
// tears down its own pty master, not a product bug — the other three exit
// paths (which end the process via a keypress or signal while the pty stays
// open) don't hit this limitation and exercise the same cleanup() path.
//
// Best-effort: skips cleanly if `expect` isn't installed (matches the
// swiftc-availability skip pattern in ax-helper.integration.test.ts).

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0;
let fail = 0;
let skip = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function expectAvailable(): boolean {
	try {
		execFileSync("/usr/bin/expect", ["-v"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

// The escape sequences cleanup() unconditionally writes on the way out
// (src/tui2/entry.ts's exitSeq + PASTE_MODE_EXIT via mouseExitSequence()):
// show cursor, disable X10/SGR mouse tracking + alt-scroll, exit alt screen,
// disable bracketed paste. All must appear in the raw PTY output.
const CLEANUP_MARKERS = [
	"\x1b[?25h", // show cursor
	"\x1b[?1000l", // disable X10 mouse tracking
	"\x1b[?1006l", // disable SGR mouse mode
	"\x1b[?1049l", // exit alt screen
	"\x1b[?2004l", // disable bracketed paste
];

const EXPECT_SCRIPT = `
# The full battery runs ~950 files beside this smoke, so bun startup and the
# wire listener can take far longer than a quiet machine needs. Deadlines are
# generous; the assertions themselves are unchanged.
set timeout 30
set method [lindex $argv 0]
set bin [lindex $argv 1]
log_user 1
# --full: startup picker'i atla. Picker acikken Ctrl+D/Ctrl+C overlay'e
# gomulur (cikis uretmez); bu test besteci (composer) cikis yollarini olcer,
# picker'i degil (onu picker.exp kapsar). Ortamda skip degiskenleri yoksa
# (CI, harness) picker acilir ve test cevresel olarak asili kalirdi (Eyl 2026).
spawn env -u NAKATA_WIRE_AUTOLISTEN SVELKA_WIRE_AUTOLISTEN=1 bun $bin --full
set pid_spawned $spawn_id
set marker [lindex $argv 2]
set listener_deadline [expr {[clock milliseconds] + 45000}]
while {![file exists $marker] && [clock milliseconds] < $listener_deadline} {
	# Drain PTY output while waiting; an unread macOS PTY fills its 1 KiB kernel
	# buffer during initial ANSI frame rendering and stalls stdout.write before
	# setTimeout(ensureWireAutoListen, 0) can fire.
	expect -timeout 1 -re {.+} {} timeout {}
}
if {$method eq "ctrl-d"} {
	send "\\x04"
} elseif {$method eq "ctrl-c"} {
	send "\\x03"
} elseif {$method eq "sigterm"} {
	# Redirect both streams so Expect does not need to allocate its own error
	# capture file before delivering the signal in restricted sandboxes.
	exec kill -TERM [exp_pid -i $pid_spawned] >/dev/null 2>/dev/null
}
set timeout 25
expect {
	eof {
		set child_status [wait -i $pid_spawned]
		if {[lindex $child_status 2] != 0 || [lindex $child_status 3] != 0 || [llength $child_status] > 4} {
			puts "===ABNORMAL_CHILD_EXIT=== $child_status"
			exit 1
		}
		puts "\\n===EOF_REACHED==="
	}
	timeout { puts "\\n===TIMEOUT_STILL_ALIVE==="; exit 1 }
}
`;

function runExitPath(scriptPath: string, method: string, bin: string, marker: string): { exited: boolean; output: string } {
	const r = spawnSync("/usr/bin/expect", [scriptPath, method, bin, marker], {
		encoding: "utf8",
		// Pass env explicitly: Bun runtimes may snapshot the startup environment when env is omitted.
		// Explicitly forward the disposable HOME and fake Wire path set below.
		env: isolatedMemoryEnv(process.env),
		timeout: 90_000,
	});
	const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
	return { exited: r.status === 0 && output.includes("EOF_REACHED"), output };
}

// Drives the real binary with the three startup-picker-skip env vars explicitly
// unset (so shouldShowStartupPicker() in src/tui2/shared/startup-picker.ts can't
// short-circuit on this environment's persisted/inherited choice), confirms the
// picker actually renders (permission-mode option list visible), sends a real
// digit keystroke and confirms the screen changed (proves a keypress reaches
// the picker, not just that the process is alive), then exits via Esc.
const PICKER_SCRIPT = `
set timeout 30
set bin [lindex $argv 0]
log_user 0
spawn env -u SVELKA_LEAN -u NAKATA_LEAN -u SVELKA_PERMISSION_MODE -u NAKATA_PERMISSION_MODE -u SVELKA_LEARN_ON_START -u NAKATA_LEARN_ON_START -u SVELKA_AUTO_MODE -u NAKATA_AUTO_MODE -u NAKATA_WIRE_AUTOLISTEN SVELKA_WIRE_AUTOLISTEN=1 bun $bin
expect {
	"Bypass" { puts "\\n===PICKER_RENDERED===" }
	timeout { puts "\\n===PICKER_TIMEOUT==="; exit 1 }
}
set before $expect_out(buffer)
send "2"
set timeout 3
expect {
	-re {.+} {}
	timeout {}
}
if {$expect_out(buffer) ne $before} {
	puts "\\n===KEYPRESS_ACCEPTED==="
} else {
	puts "\\n===KEYPRESS_NO_EFFECT==="
}
send "\\x1b"
set timeout 25
expect {
	eof { puts "\\n===EOF_REACHED===" }
	timeout { puts "\\n===TIMEOUT_STILL_ALIVE==="; exit 1 }
}
`;

function runPickerCheck(scriptPath: string, bin: string): { rendered: boolean; keypress: boolean; exited: boolean } {
	const r = spawnSync("/usr/bin/expect", [scriptPath, bin], {
		encoding: "utf8",
		env: isolatedMemoryEnv(process.env),
		timeout: 45_000,
	});
	const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
	return {
		rendered: output.includes("PICKER_RENDERED"),
		keypress: output.includes("KEYPRESS_ACCEPTED"),
		exited: output.includes("EOF_REACHED"),
	};
}

// Pre-existing, unrelated `wire listen` sessions (e.g. another already-running
// `svelka` on this machine, kept alive by a supervising launchd relay) are a
// real possibility on a shared dev box and must not make this check meaningless
// or flaky. We snapshot the set of wire-listener PIDs before spawning the
// binary under test and only flag a leak if a PID that did NOT exist in that
// snapshot is still alive afterward — i.e. one this specific test invocation
// itself spawned and failed to clean up.
function wireListenerPids(): Set<string> {
	const r = spawnSync("pgrep", ["-f", process.env.SVELKA_WIRE_BIN!], { encoding: "utf8" });
	if (r.status !== 0) return new Set();
	return new Set(r.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
}

function newWireChildLeaked(before: Set<string>): boolean {
	const after = wireListenerPids();
	for (const pid of after) if (!before.has(pid)) return true;
	return false;
}

function main(): void {
	if (!expectAvailable()) {
		skip++;
		console.error("  SKIP all checks: `expect` is not installed on this machine");
		console.error(`\nsmoke-tui-pty-lifecycle: ${pass} passed, ${fail} failed, ${skip} skipped`);
		process.exit(0);
	}

	const dir = mkdtempSync(join(tmpdir(), "svelka-pty-lifecycle-"));
	// Bu test yalnız kendi dinleyicisini sayar. Başka oturumları öldürmez;
	// gerçek relay sözleşmesi smoke-wire-lifecycle-runtime.ts tarafından sınanır.
	const wireBin = join(dir, "wire-fixture");
	const marker = join(dir, "listener-started");
	writeFileSync(wireBin, [
		"#!/bin/sh",
		'case "$1" in',
		'init) echo "Agent: abc12345 @ lifecycle" ;;',
		'whoami) echo "abc12345 @ lifecycle" ;;',
		'register) echo "Registered" ;;',
		`listen) printf '%s\\n' \"$HOME\" > '${marker}'; echo 'Listening as abc12345...'; trap 'exit 0' TERM INT; while :; do sleep 0.05; done ;;`,
		'esac',
	].join("\n"));
	chmodSync(wireBin, 0o700);
	process.env.HOME = dir;
	// Rename compatibility installs NAKATA_* aliases back onto legacy SVELKA_*
	// names at child startup. Pin BOTH namespaces so an inherited deploy-time
	// NAKATA_WIRE_BIN cannot overwrite this suite's fake fixture.
	process.env.NAKATA_RUNTIME_HOME = dir;
	process.env.SVELKA_RUNTIME_HOME = dir;
	process.env.NAKATA_WIRE_BIN = wireBin;
	process.env.SVELKA_WIRE_BIN = wireBin;
	// Hermetic runs (env -i) carry no provider keys; bypass the interactive
	// first-run API-key wizard so this test exercises the TUI lifecycle itself.
	process.env.NAKATA_SKIP_ONBOARDING = "1";
	const scriptPath = join(dir, "lifecycle.exp");
	writeFileSync(scriptPath, EXPECT_SCRIPT, "utf8");
	const pickerScriptPath = join(dir, "picker.exp");
	writeFileSync(pickerScriptPath, PICKER_SCRIPT, "utf8");
	const bin = join(process.cwd(), "bin", "svelka.ts");

	// Startup picker: force it past any inherited/persisted skip state (see
	// shouldShowStartupPicker() in src/tui2/shared/startup-picker.ts) so this
	// assertion is meaningful regardless of this machine's env/session state.
	let wireBefore = wireListenerPids();
	const picker = runPickerCheck(pickerScriptPath, bin);
	check("startup picker: renders when env/persisted choice is absent", picker.rendered);
	check("startup picker: a real keypress changes the rendered screen", picker.keypress);
	check("startup picker: Esc exits cleanly", picker.exited);
	spawnSync("sleep", ["1"]);
	check("startup picker: no lingering wire-listener child process", !newWireChildLeaked(wireBefore));

	for (const method of ["ctrl-d", "ctrl-c", "sigterm"] as const) {
		rmSync(marker, { force: true });
		wireBefore = wireListenerPids();
		const { exited, output } = runExitPath(scriptPath, method, bin, marker);
		check(`${method}: process exits (no hang)`, exited);
		if (!existsSync(marker)) {
			console.error(`  diagnostic ${method}: listener marker missing; child output tail follows`);
			console.error(output.split("\n").slice(-80).join("\n"));
		}
		check(`${method}: listener actually started`, existsSync(marker));
		check(`${method}: listener inherited the disposable HOME`, existsSync(marker) && readFileSync(marker, "utf8").trim() === dir);
		for (const marker of CLEANUP_MARKERS) {
			check(
				`${method}: terminal cleanup marker present (${JSON.stringify(marker)})`,
				output.includes(marker),
			);
		}
		// Give the OS a moment to reap the child before checking for survivors.
		spawnSync("sleep", ["1"]);
		check(`${method}: no lingering wire-listener child process`, !newWireChildLeaked(wireBefore));
	}

	rmSync(dir, { recursive: true, force: true });

	console.error(`\nsmoke-tui-pty-lifecycle: ${pass} passed, ${fail} failed, ${skip} skipped`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
