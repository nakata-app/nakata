// Liveness handshake between a live autonomous-mode TUI and the launchd
// "watchdog" that is supposed to relaunch the loop only if the TUI dies.
//
// Without it the watchdog fired every interval regardless of TUI health and
// started a SECOND agent against the same session file, interleaving records
// into one JSONL and corrupting tool pairing (multi-process writers are
// unsupported, see session/store.ts). The TUI writes a heartbeat while the loop
// runs; the watchdog-spawned headless run checks it and bows out when a healthy
// TUI already owns the session.

import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";

export interface WatchdogHeartbeat {
	pid: number;
	/** Epoch ms of the last refresh. */
	ts: number;
	cwd: string;
}

const HEARTBEAT_FILE = "autonomous-watchdog.json";

function heartbeatDirectory(home: string, create: boolean): string | null {
	const dir = join(home, ".svelka");
	try {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(dir);
		} catch {
			if (!create) return null;
			mkdirSync(dir, { mode: 0o700 });
			stat = lstatSync(dir);
		}
		return stat.isDirectory() && !stat.isSymbolicLink() ? dir : null;
	} catch {
		return null;
	}
}

function heartbeatPath(home: string, createDir = false): string | null {
	const dir = heartbeatDirectory(home, createDir);
	return dir ? join(dir, HEARTBEAT_FILE) : null;
}

export function writeHeartbeat(
	pid: number,
	cwd: string,
	now: number,
	home: string = homedir(),
): void {
	try {
		const path = heartbeatPath(home, true);
		if (!path) return;
		const body: WatchdogHeartbeat = { pid, ts: now, cwd };
		// Complete-then-rename through a random private sibling. The previous
		// predictable `${path}.tmp.${pid}` leaf could be pre-created as a symlink;
		// writeFileSync then truncated its target before rename. atomicWriteFile
		// uses a random sibling and replaces a leaf symlink rather than following it.
		atomicWriteFile(path, JSON.stringify(body), { replaceSymlink: true });
	} catch {
		/* best-effort: a missing heartbeat only makes the watchdog take over */
	}
}

export function clearHeartbeat(home: string = homedir()): void {
	try {
		const path = heartbeatPath(home, false);
		if (!path) return;
		rmSync(path, { force: true });
	} catch {
		/* ignore */
	}
}

export function readHeartbeat(home: string = homedir()): WatchdogHeartbeat | null {
	try {
		const path = heartbeatPath(home, false);
		if (!path) return null;
		const leaf = lstatSync(path);
		if (!leaf.isFile() || leaf.isSymbolicLink()) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WatchdogHeartbeat>;
		if (
			!Number.isSafeInteger(parsed.pid) ||
			(parsed.pid ?? 0) <= 0 ||
			typeof parsed.ts !== "number" ||
			!Number.isFinite(parsed.ts) ||
			parsed.ts < 0 ||
			typeof parsed.cwd !== "string" ||
			parsed.cwd.length === 0 ||
			parsed.cwd.length > 4096 ||
			/[\0\r\n]/.test(parsed.cwd)
		) return null;
		return { pid: parsed.pid, ts: parsed.ts, cwd: parsed.cwd } as WatchdogHeartbeat;
	} catch {
		/* missing, untrusted, or corrupt heartbeat → treat as no live TUI */
		return null;
	}
}

/**
 * A live TUI owns the autonomous loop when its heartbeat is recent AND its
 * process is still alive. staleMs must exceed the watchdog interval so a TUI
 * that is merely a little behind on refreshes is not declared dead.
 */
export function isTuiAlive(
	now: number,
	staleMs: number,
	home: string = homedir(),
): boolean {
	const h = readHeartbeat(home);
	if (!h) return false;
	if (now - h.ts > staleMs) return false; // heartbeat too old → TUI likely gone
	try {
		process.kill(h.pid, 0); // signal 0 = existence probe; throws if pid is gone
		return true;
	} catch {
		return false;
	}
}
