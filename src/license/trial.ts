// Coding free trial: 90 days from first successful start on this machine
// (365 for trials started before 2026-10-15, see trialDaysFor). Then $10/mo coding.
//
// Anti-abuse (best-effort, offline):
//   - HMAC seal binds startedAt to machine fingerprint (edit startedAt → lock)
//   - Dual store (trial.json + hidden stamp) resists casual file delete of one
//   - lastSeenAt + clock-rollback detection
//   - future startedAt rejected
// State is still local: determined attacker can reset with effort. Paid value
// stays server-enforced. Reverse engineering / trial fraud remains prohibited.

import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { machineFingerprint } from "./machine.ts";
import { sealsEqual, trialSeal } from "./seal.ts";

/** Calendar days of free coding after first run.
 *  - Trials started on or after TRIAL_14_FROM get 14 days (commercial production).
 *  - Trials started between SHORT_TRIAL_FROM and TRIAL_14_FROM get 90 days.
 *  - Earlier trials keep LEGACY_TRIAL_DAYS (365 days).
 *  The server copy lives in nakata-app `_private/routes/cli-gateway.js` (TRIAL_14_FROM_MS)
 *  and MUST match. */
export const TRIAL_DAYS = 14;
export const TRIAL_SECONDS = TRIAL_DAYS * 86400;
export const LEGACY_90_TRIAL_DAYS = 90;
export const LEGACY_TRIAL_DAYS = 365;
export const SHORT_TRIAL_FROM = Date.UTC(2026, 9, 15) / 1000;
export const TRIAL_14_FROM = Date.UTC(2026, 10, 10) / 1000;

export function trialDaysFor(startedAt: number): number {
	if (startedAt < SHORT_TRIAL_FROM) return LEGACY_TRIAL_DAYS;
	if (startedAt < TRIAL_14_FROM) return LEGACY_90_TRIAL_DAYS;
	return TRIAL_DAYS;
}

/** Max clock skew: if wall clock jumps backward more than this, trial locks. */
const CLOCK_ROLLBACK_MAX_SEC = 2 * 86400;
/** startedAt more than this in the future → tamper. */
const FUTURE_START_SKEW_SEC = 3600;

export interface TrialState {
	/** Unix seconds when the trial clock started. */
	startedAt: number;
	/** Last successful product check (unix seconds). */
	lastSeenAt?: number;
	/** machineFingerprint at stamp time. */
	mid?: string;
	/** HMAC seal over startedAt|mid. */
	seal?: string;
}

export function trialPath(home: string = homedir()): string {
	return join(home, ".svelka", "trial.json");
}

/** Hidden dual stamp (harder to "only delete trial.json" reset). */
export function trialStampPath(home: string = homedir()): string {
	return join(home, ".svelka", ".trial-stamp");
}

/**
 * trial.json is read-modified-written by both this module and trial-notify.ts.
 * Two svelka processes racing here can clobber each other's fields (dropped
 * lastSeenAt bump, dropped notify flag, duplicate reminder). Guard the
 * critical section with a short mkdir-based lock; if it can't be acquired
 * within LOCK_WAIT_MS, proceed unlocked rather than hang (this file is soft
 * UX, not a source of truth worth blocking product startup over).
 */
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 3_000;

function trialLockPath(home: string): string {
	return join(home, ".svelka", "trial.lock");
}

export function withTrialLock<T>(home: string, fn: () => T): T {
	const lock = trialLockPath(home);
	const ownerPath = join(lock, "owner");
	const ownerToken = randomUUID();
	try {
		mkdirSync(dirname(lock), { recursive: true });
	} catch {
		return fn();
	}
	const deadline = Date.now() + LOCK_WAIT_MS;
	let acquired = false;
	while (true) {
		try {
			mkdirSync(lock);
			try {
				writeFileSync(ownerPath, ownerToken, { flag: "wx", mode: 0o600 });
				acquired = true;
			} catch {
				rmSync(lock, { recursive: true, force: true });
				return fn();
			}
			break;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") return fn();
			try {
				if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
					rmSync(lock, { recursive: true, force: true });
					continue;
				}
			} catch {
				// The lock may have disappeared between mkdir and stat; retry below.
			}
			if (Date.now() >= deadline) break;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	try {
		return fn();
	} finally {
		if (acquired) {
			try {
				if (readFileSync(ownerPath, "utf8") === ownerToken) {
					rmSync(lock, { recursive: true, force: true });
				}
			} catch {
				/* ignore */
			}
		}
	}
}

function readJsonFile(path: string): TrialState | null {
	if (!existsSync(path)) return null;
	try {
		const j = JSON.parse(readFileSync(path, "utf8")) as Partial<TrialState>;
		if (typeof j.startedAt !== "number" || !Number.isFinite(j.startedAt) || j.startedAt <= 0) {
			return null;
		}
		const out: TrialState = { startedAt: Math.floor(j.startedAt) };
		if (typeof j.lastSeenAt === "number" && Number.isFinite(j.lastSeenAt)) {
			out.lastSeenAt = Math.floor(j.lastSeenAt);
		}
		if (typeof j.mid === "string" && j.mid.length > 0) out.mid = j.mid;
		if (typeof j.seal === "string" && j.seal.length > 0) out.seal = j.seal;
		return out;
	} catch {
		return null;
	}
}

function writeState(home: string, state: TrialState): void {
	const primary = trialPath(home);
	const stamp = trialStampPath(home);
	withTrialLock(home, () => {
		try {
			mkdirSync(dirname(primary), { recursive: true });
			// Preserve non-trial fields (notify email etc.) in trial.json
			let prev: Record<string, unknown> = {};
			try {
				if (existsSync(primary)) {
					prev = JSON.parse(readFileSync(primary, "utf8")) as Record<string, unknown>;
				}
			} catch {
				/* ignore */
			}
			const body = { ...prev, ...state };
			writeFileSync(primary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
			writeFileSync(stamp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
		} catch {
			/* disk fail: in-memory only this process */
		}
	});
}

function mergeDual(home: string): TrialState | null {
	const a = readJsonFile(trialPath(home));
	const b = readJsonFile(trialStampPath(home));
	if (!a && !b) return null;
	if (a && !b) return a;
	if (!a && b) return b;
	// Both exist: earliest startedAt wins (anti "extend by rewriting one file")
	if (a!.startedAt !== b!.startedAt) {
		return a!.startedAt <= b!.startedAt ? a : b;
	}
	// Prefer the one with seal
	if (a!.seal && !b!.seal) return a;
	if (b!.seal && !a!.seal) return b;
	// Prefer higher lastSeenAt
	const la = a!.lastSeenAt ?? 0;
	const lb = b!.lastSeenAt ?? 0;
	return la >= lb ? a : b;
}

function sealState(startedAt: number, mid: string): TrialState {
	return {
		startedAt,
		mid,
		seal: trialSeal(startedAt, mid),
		lastSeenAt: startedAt,
	};
}

export type TrialTamperReason =
	| "seal_mismatch"
	| "clock_rollback"
	| "future_start"
	| "dual_conflict";

/**
 * Ensure a trial clock exists. Idempotent: first call stamps now; later calls
 * leave the stamp alone (unless re-seal migration for legacy files).
 */
export function ensureTrialStarted(
	nowSeconds: number = Math.floor(Date.now() / 1000),
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): TrialState {
	const existing = mergeDual(home);
	const mid = machineFingerprint(env);
	const now = Math.floor(nowSeconds);

	if (!existing) {
		const state = sealState(now, mid);
		writeState(home, state);
		return state;
	}

	// Legacy file without seal: migrate once (bind current machine + startedAt).
	if (!existing.seal || !existing.mid) {
		const migrated: TrialState = {
			startedAt: existing.startedAt,
			mid,
			seal: trialSeal(existing.startedAt, mid),
			lastSeenAt: Math.max(existing.lastSeenAt ?? existing.startedAt, now),
		};
		writeState(home, migrated);
		return migrated;
	}

	return existing;
}

export function readTrial(home: string = homedir()): TrialState | null {
	return mergeDual(home);
}

export interface TrialStatus {
	/** Clock has been started (file exists or just created). */
	started: boolean;
	/** Still inside the free window and not tampered. */
	active: boolean;
	/** Whole days remaining (0 if expired or not started). */
	daysRemaining: number;
	/** Unix seconds when trial ends; null if not started. */
	endsAt: number | null;
	startedAt: number | null;
	/** Integrity failure → treat as locked (not free reset). */
	tampered: boolean;
	tamperReason?: TrialTamperReason;
}

function evaluateIntegrity(
	state: TrialState,
	now: number,
	mid: string,
): { ok: true } | { ok: false; reason: TrialTamperReason } {
	if (state.startedAt > now + FUTURE_START_SKEW_SEC) {
		return { ok: false, reason: "future_start" };
	}
	if (state.seal && state.mid) {
		const expect = trialSeal(state.startedAt, state.mid);
		if (!sealsEqual(expect, state.seal)) {
			return { ok: false, reason: "seal_mismatch" };
		}
		// Machine change with same sealed trial → not a free new trial; lock.
		// (Paid license is separate.) Re-install on new machine without paying
		// after full trial is the abuse case we harden against when mid was set.
		if (state.mid !== mid) {
			return { ok: false, reason: "seal_mismatch" };
		}
	}
	// Wall clock far behind lastSeen → rolled back to re-extend trial.
	if (
		typeof state.lastSeenAt === "number" &&
		state.lastSeenAt - now > CLOCK_ROLLBACK_MAX_SEC
	) {
		return { ok: false, reason: "clock_rollback" };
	}
	return { ok: true };
}

export function trialStatus(
	nowSeconds: number = Math.floor(Date.now() / 1000),
	home: string = homedir(),
	/** When true, create the stamp if missing (call on real product entry). */
	startIfMissing = false,
	env: NodeJS.ProcessEnv = process.env,
): TrialStatus {
	const now = Math.floor(nowSeconds);
	const mid = machineFingerprint(env);
	const state = startIfMissing
		? ensureTrialStarted(now, home, env)
		: mergeDual(home);

	if (!state) {
		return {
			started: false,
			active: false,
			daysRemaining: 0,
			endsAt: null,
			startedAt: null,
			tampered: false,
		};
	}

	const integrity = evaluateIntegrity(state, now, mid);
	if (!integrity.ok) {
		return {
			started: true,
			active: false,
			daysRemaining: 0,
			endsAt: state.startedAt + trialDaysFor(state.startedAt) * 86400,
			startedAt: state.startedAt,
			tampered: true,
			tamperReason: integrity.reason,
		};
	}

	// Refresh lastSeen (monotonic): never decrease.
	const lastSeen = Math.max(state.lastSeenAt ?? state.startedAt, now);
	if (lastSeen !== state.lastSeenAt || !state.seal) {
		const sealed: TrialState = {
			startedAt: state.startedAt,
			mid: state.mid ?? mid,
			seal: state.seal ?? trialSeal(state.startedAt, state.mid ?? mid),
			lastSeenAt: lastSeen,
		};
		// Only write if we started the trial path or seal was missing
		if (startIfMissing || !state.seal || lastSeen !== state.lastSeenAt) {
			writeState(home, sealed);
		}
	}

	const endsAt = state.startedAt + trialDaysFor(state.startedAt) * 86400;
	const remaining = endsAt - now;
	const active = remaining > 0;
	const daysRemaining = active
		? remaining <= 86400
			? 1
			: Math.ceil(remaining / 86400)
		: 0;
	return {
		started: true,
		active,
		daysRemaining,
		endsAt,
		startedAt: state.startedAt,
		tampered: false,
	};
}
