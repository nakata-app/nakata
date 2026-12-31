// Live session lease tracking: detects when a session is currently open in
// another live Nakata process so opening the same session from two terminals
// prompts the user to fork instead of silently colliding on the same transcript.

import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { canonicalSessionCwd } from "./jsonl-store.ts";
import { isValidSessionId } from "./store.ts";

export interface SessionLiveLease {
	sessionId: string;
	cwd: string;
	pid: number;
	tty?: string;
	startedAt: number;
}

export interface LeaseOptions {
	home?: string;
	pid?: number;
	tty?: string;
	isAlive?: (pid: number) => boolean;
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		// EPERM means the process exists under another UID/privilege boundary.
		return code === "EPERM";
	}
}

function leasesDir(home: string): string {
	return join(home, ".svelka", "session-leases");
}

function leasePath(cwd: string, sessionId: string, home: string): string {
	if (!isValidSessionId(sessionId)) throw new Error("invalid session id");
	// Hash the canonical cwd, matching projectDir's session identity: a symlinked
	// path alias (/var vs /private/var) of the same workspace must map to one
	// lease, otherwise two processes silently collide on the same transcript.
	const key = createHash("sha256")
		.update(`${canonicalSessionCwd(cwd)}\0${sessionId}`)
		.digest("hex")
		.slice(0, 32);
	return join(leasesDir(home), `${key}.json`);
}

function readRawLease(path: string): SessionLiveLease | null {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionLiveLease>;
		if (
			typeof parsed.sessionId !== "string" ||
			typeof parsed.cwd !== "string" ||
			typeof parsed.pid !== "number" ||
			!Number.isInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			typeof parsed.startedAt !== "number"
		) {
			return null;
		}
		return {
			sessionId: parsed.sessionId,
			cwd: parsed.cwd,
			pid: parsed.pid,
			tty: typeof parsed.tty === "string" && parsed.tty.trim() ? parsed.tty.trim() : undefined,
			startedAt: parsed.startedAt,
		};
	} catch {
		return null;
	}
}

function detectCurrentTty(): string | undefined {
	const raw = process.env.TTY || process.env.SSH_TTY || "";
	const clean = raw.replace(/^\/dev\//, "").trim();
	return clean || undefined;
}

/** Record that the current process owns an active session. */
export function acquireSessionLease(
	cwd: string,
	sessionId: string,
	opts: LeaseOptions = {},
): SessionLiveLease | null {
	if (!isValidSessionId(sessionId)) return null;
	const home = opts.home ?? runtimeHome();
	const pid = opts.pid ?? process.pid;
	const tty = opts.tty ?? detectCurrentTty();
	const dir = leasesDir(home);
	const target = leasePath(cwd, sessionId, home);
	const lease: SessionLiveLease = {
		sessionId,
		cwd: resolve(cwd),
		pid,
		...(tty ? { tty } : {}),
		startedAt: Date.now(),
	};
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${target}.tmp.${pid}.${randomBytes(4).toString("hex")}`;
		writeFileSync(tmp, `${JSON.stringify(lease)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, target);
		chmodSync(target, 0o600);
		return lease;
	} catch {
		return null;
	}
}

/** Release a session lease only if it still belongs to this process. */
export function releaseSessionLease(
	cwd: string,
	sessionId: string,
	opts: LeaseOptions = {},
): boolean {
	if (!isValidSessionId(sessionId)) return false;
	const home = opts.home ?? runtimeHome();
	const pid = opts.pid ?? process.pid;
	let target: string;
	try {
		target = leasePath(cwd, sessionId, home);
	} catch {
		return false;
	}
	const existing = readRawLease(target);
	if (!existing) return false;
	if (existing.pid !== pid) return false;
	try {
		rmSync(target, { force: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Return the live lease if another ALIVE process currently holds this session.
 * Automatically reaps stale leases left behind by crashed processes.
 * Returns null if no lease exists, the holder is dead, or the holder is this process.
 */
export function readActiveSessionLease(
	cwd: string,
	sessionId: string,
	opts: LeaseOptions = {},
): SessionLiveLease | null {
	if (!isValidSessionId(sessionId)) return null;
	const home = opts.home ?? runtimeHome();
	const selfPid = opts.pid ?? process.pid;
	const aliveCheck = opts.isAlive ?? isProcessAlive;
	let target: string;
	try {
		target = leasePath(cwd, sessionId, home);
	} catch {
		return null;
	}
	const existing = readRawLease(target);
	if (!existing) return null;
	if (existing.pid === selfPid) return null;
	if (!aliveCheck(existing.pid)) {
		try {
			rmSync(target, { force: true });
		} catch {
			/* best-effort stale cleanup */
		}
		return null;
	}
	return existing;
}
