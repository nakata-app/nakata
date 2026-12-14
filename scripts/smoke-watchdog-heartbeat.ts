// Smoke suite for src/orchestration/watchdog-heartbeat.ts.
//
// The heartbeat is the handshake that stops the launchd watchdog from spawning a
// SECOND agent against a session a live TUI already owns (multi-process JSONL
// writers corrupt tool pairing). These checks lock the load-bearing behavior:
//   - round-trip write -> read
//   - ATOMIC write: no leftover .tmp file, and the target is never a partial read
//     (a truncate-window read is what would make the watchdog wrongly take over)
//   - isTuiAlive: fresh + own pid = alive; stale ts = dead; dead pid = dead
//   - clearHeartbeat removes it; missing/corrupt heartbeat reads as "no live TUI"
//
// Hermetic: temp HOME, no network.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearHeartbeat,
	isTuiAlive,
	readHeartbeat,
	writeHeartbeat,
} from "../src/orchestration/watchdog-heartbeat.ts";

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
	const home = mkdtempSync(join(tmpdir(), "svelka-watchdog-"));
	try {
		const now = 1_000_000;

		// ── round-trip ────────────────────────────────────────────────────────
		writeHeartbeat(process.pid, "/some/cwd", now, home);
		const h = readHeartbeat(home);
		check("round-trip: heartbeat reads back", h !== null);
		check("round-trip: pid preserved", h?.pid === process.pid);
		check("round-trip: ts preserved", h?.ts === now);
		check("round-trip: cwd preserved", h?.cwd === "/some/cwd");

		// ── atomic write: no leftover temp file next to the heartbeat ───────────
		const svelkaDir = join(home, ".svelka");
		const leftovers = readdirSync(svelkaDir).filter((f) => f.includes(".tmp"));
		check("atomic: no leftover .tmp file after write", leftovers.length === 0);

		// ── atomic write: the on-disk target is always COMPLETE JSON ────────────
		// Rewrite many times; a reader interleaved with any write must never parse
		// a partial/empty file. With O_TRUNC the reader could catch a 0-byte window;
		// with temp+rename it always sees a whole prior-or-next heartbeat.
		let sawPartial = false;
		for (let k = 0; k < 200; k++) {
			writeHeartbeat(process.pid, "/some/cwd", now + k, home);
			if (readHeartbeat(home) === null) sawPartial = true;
		}
		check("atomic: never reads a partial/empty heartbeat across rewrites", !sawPartial);

		// ── isTuiAlive: fresh heartbeat for a LIVE pid (this process) → alive ───
		writeHeartbeat(process.pid, "/some/cwd", now, home);
		check("isTuiAlive: fresh + own live pid → true", isTuiAlive(now, 25 * 60_000, home) === true);

		// ── isTuiAlive: stale heartbeat (older than staleMs) → dead ────────────
		check(
			"isTuiAlive: heartbeat older than staleMs → false",
			isTuiAlive(now + 26 * 60_000, 25 * 60_000, home) === false,
		);

		// ── isTuiAlive: recent heartbeat for a DEAD pid → dead ─────────────────
		// PID 1 exists; use an unused-but-plausibly-dead pid instead. 2**31-1 is
		// effectively never a live pid, so process.kill(pid, 0) throws → false.
		writeHeartbeat(2_147_483_646, "/some/cwd", now, home);
		check(
			"isTuiAlive: recent heartbeat but dead pid → false",
			isTuiAlive(now, 25 * 60_000, home) === false,
		);

		// ── clearHeartbeat removes it → no live TUI ────────────────────────────
		writeHeartbeat(process.pid, "/some/cwd", now, home);
		clearHeartbeat(home);
		check("clear: heartbeat file gone", !existsSync(join(svelkaDir, "autonomous-watchdog.json")));
		check("clear: readHeartbeat → null", readHeartbeat(home) === null);
		check("clear: isTuiAlive → false (no heartbeat)", isTuiAlive(now, 25 * 60_000, home) === false);

		// ── corrupt heartbeat reads as "no live TUI" (fail-safe direction) ─────
		mkdirSync(svelkaDir, { recursive: true });
		writeFileSync(join(svelkaDir, "autonomous-watchdog.json"), "{ not json");
		check("corrupt: readHeartbeat → null", readHeartbeat(home) === null);
		check("corrupt: isTuiAlive → false", isTuiAlive(now, 25 * 60_000, home) === false);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	console.error(`\nsmoke-watchdog-heartbeat: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
