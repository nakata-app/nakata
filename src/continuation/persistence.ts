// persistence.ts — minimal, structured persistence of autonomous continuation
// state so /resume and process restart are DETERMINISTIC (Agent -1 audit P1d).
//
// Before: autonomous/goal state was TUI-local `let`s in entry.ts, restored by
// nothing, while the launchd watchdog survived and could re-fire the OLD goal in
// the background — a "half-resumed" state and a token-spend hazard.
//
// Contract: we persist ONLY the minimum needed to make a coherent decision on
// restart — never arbitrary TUI internals. The persisted record answers exactly
// one question: "was an autonomous goal-locked run active for this project, and
// what was its goal?" The TUI decides on startup whether to offer resuming it;
// the watchdog cleanup uses the same record so continuation and watchdog agree.
//
// Project-scoped, same convention as workstate.json (~/.svelka/projects/<key>/).

import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

const MAX_CONTINUATION_BYTES = 16 * 1024;

/** The minimum structured record for a resumable autonomous run. */
/**
 * Durable autonomous-loop POLICY/MECHANICS record.
 *
 * M5 (source-of-truth consolidation): this record no longer stores anything that
 * is EXECUTION TRUTH — that is owned exclusively by the Act (act/store.ts):
 * identity, status, outcome, evidence, cursor, goal, and start time all live on
 * the Act. The former `active`/`goal`/`startedAt` fields duplicated Act state and
 * were write-only here, so they are removed. What remains is genuine loop policy
 * that Act does NOT own:
 *   - iterations: the autonomous iteration count backing the safety cap;
 *   - pid: the owner process, for watchdog/orphan detection.
 * loadContinuation tolerates (and drops) the old fields for backward compat.
 */
export interface AutonomousContinuationRecord {
	/** Iterations completed so far (so the cap survives restart). LOOP POLICY. */
	iterations: number;
	/** PID that owns the live run; lets a restart detect a dead owner. MECHANIC. */
	pid: number;
}

/** base64url of the cwd — same keying as workstate, stable across runs. */
function projectKey(cwd: string): string {
	return createHash("sha256").update(cwd).digest("base64url").slice(0, 32);
}

function trustedRecordDirectory(cwd: string, home: string, create: boolean): string | null {
	const root = resolveNakataStateDir(home);
	let current = root;
	for (const segment of ["", "projects", projectKey(cwd)]) {
		current = join(current, segment);
		try { assertNoSymlinkAncestors(current, "continuation"); } catch { return null; }
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(current);
		} catch {
			if (!create) return null;
			try {
				mkdirSync(current, { mode: 0o700 });
				stat = lstatSync(current);
			} catch {
				return null;
			}
		}
		if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
	}
	return current;
}

function recordPath(cwd: string, home: string, createDir: boolean): string | null {
	const dir = trustedRecordDirectory(cwd, home, createDir);
	return dir ? join(dir, "continuation.json") : null;
}

function validRecord(value: unknown): value is AutonomousContinuationRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Partial<AutonomousContinuationRecord>;
	return Number.isSafeInteger(record.iterations) &&
		(record.iterations ?? -1) >= 0 &&
		Number.isSafeInteger(record.pid) &&
		(record.pid ?? 0) > 0;
}

/**
 * Persist the autonomous continuation record. Called when an autonomous run
 * starts and after each iteration so a restart sees the current iteration count.
 * Best-effort: never throws into the loop.
 */
export function saveContinuation(
	cwd: string,
	record: AutonomousContinuationRecord,
	home: string = runtimeHome(),
): void {
	try {
		if (!validRecord(record)) return;
		const p = recordPath(cwd, home, true);
		if (!p) return;
		// Atomic sibling+rename replaces a malicious leaf symlink rather than
		// truncating its target and ensures readers see a complete policy record.
		atomicWriteFile(p, `${JSON.stringify(record, null, 2)}\n`, { replaceSymlink: true });
	} catch {
		/* advisory; a failed persist must not abort the run */
	}
}

/** Read the persisted record, or null when none/corrupt/untrusted. */
export function loadContinuation(
	cwd: string,
	home: string = runtimeHome(),
): AutonomousContinuationRecord | null {
	try {
		const p = recordPath(cwd, home, false);
		if (!p) return null;
		const text = readSafeContinuation(p);
		if (text === null) return null;
		const parsed = JSON.parse(text) as unknown;
		if (!validRecord(parsed)) return null;
		// Old (pre-M5) records may carry active/goal/startedAt extras. Structural
		// validation intentionally ignores those fields while returning only the
		// current policy/mechanics source of truth.
		return { iterations: parsed.iterations, pid: parsed.pid };
	} catch {
		return null;
	}
}

/**
 * Clear the record. MUST be called whenever the autonomous loop stops (completed,
 * failed, capped, or user-stopped) so a later restart/watchdog does not treat a
 * finished goal as still active. This is the coupling that keeps continuation
 * and watchdog consistent — "no half-resumed state."
 */
export function clearContinuation(cwd: string, home: string = runtimeHome()): void {
	try {
		const p = recordPath(cwd, home, false);
		if (!p) return;
		const leaf = lstatSync(p, { throwIfNoEntry: false });
		if (!leaf || (!leaf.isFile() && !leaf.isSymbolicLink())) return;
		unlinkSync(p);
	} catch {
		/* best-effort */
	}
}

/** True iff a recorded run's owner PID is no longer alive (orphaned). */
export function isContinuationOrphaned(
	record: AutonomousContinuationRecord,
): boolean {
	if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return true;
	try {
		process.kill(record.pid, 0);
		return false; // owner alive
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** Nonblocking, no-follow, bounded reads: no FIFO hangs or symlink traversal. */
function readSafeContinuation(p: string): string | null {
	let fd: number | undefined;
	try {
		fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > MAX_CONTINUATION_BYTES) return null;
		const data = Buffer.alloc(MAX_CONTINUATION_BYTES + 1);
		let size = 0;
		while (size < data.length) {
			const count = readSync(fd, data, size, data.length - size, null);
			if (count === 0) break;
			size += count;
		}
		const after = fstatSync(fd);
		if (size > MAX_CONTINUATION_BYTES || after.size !== size || after.ino !== before.ino || after.dev !== before.dev) return null;
		return data.toString("utf8", 0, size);
	} catch { return null; }
	finally { if (fd !== undefined) closeSync(fd); }
}
