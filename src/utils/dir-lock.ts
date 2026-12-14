// dir-lock.ts, a generic cross-process mutex.
//
// Extracted from the proven evolution-store lock (evolution/store.ts withLock)
// so the lifecycle can reuse the SAME multi-process safety instead of a weaker
// last-write-wins scheme. Mechanism: an atomic mkdir() lock directory, a PID
// owner record for stale-lock recovery, token-verified release, and a recovery
// claim inside the still-existing lock directory so two stale cleaners cannot
// accidentally quarantine a newly acquired successor lock.
//
// Guarantees: on a single machine, at most one holder of a given lockDir at a
// time across processes. It is NOT a distributed/multi-host lock.

import {
	chmodSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readlinkSync,
	readSync,
	rmSync,
	unlinkSync,
	writeSync,
	type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { assertNoSymlinkAncestors } from "./private-path.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const STALE_MTIME_MS = 4_000;
const MAX_LOCK_OWNER_BYTES = 4 * 1024;

interface LockOwner { pid: number; token: string }

function canonicalizeNakataAliasAncestors(lockDir: string): string {
	const resolvedPath = resolve(lockDir);
	const parts: string[] = [basename(resolvedPath)];
	let current = dirname(resolvedPath);
	while (true) {
		const parent = dirname(current);
		if (parent === current) break;
		const name = basename(current);
		if (name === ".svelka") {
			const stat = lstatSync(current, { throwIfNoEntry: false });
			if (stat?.isSymbolicLink()) {
				const sibling = join(parent, ".nakata");
				const target = lstatSync(sibling, { throwIfNoEntry: false });
				const ownedByUser =
					typeof process.getuid !== "function" ||
					(stat.uid === target?.uid && target.uid === process.getuid());
				if (target && !target.isSymbolicLink() && target.isDirectory() && ownedByUser) {
					try {
						if (resolve(parent, readlinkSync(current)) === sibling) {
							parts.push(".nakata");
							current = parent;
							continue;
						}
					} catch {
						// Fail closed: keep ".svelka" so assertNoSymlinkAncestors refuses it.
					}
				}
			}
		}
		parts.push(name);
		current = parent;
	}
	return join(current, ...parts.reverse());
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function writeExclusiveOwnerFile(path: string, owner: LockOwner): void {
	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_EXCL |
		(constants.O_NOFOLLOW ?? 0);
	let fd: number | undefined;
	let created = false;
	try {
		fd = openSync(path, flags, 0o600);
		created = true;
		fchmodSync(fd, 0o600);
		const payload = Buffer.from(JSON.stringify(owner), "utf8");
		let offset = 0;
		while (offset < payload.length) {
			const written = writeSync(fd, payload, offset, payload.length - offset);
			if (written <= 0) throw new Error(`dir-lock short write on ${path}`);
			offset += written;
		}
		closeSync(fd);
		fd = undefined;
	} catch (error) {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
		if (created) {
			try { unlinkSync(path); } catch { /* best effort */ }
		}
		throw error;
	}
}

function readOwnerText(path: string): string | null {
	let fd: number | undefined;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > MAX_LOCK_OWNER_BYTES) return null;
		const size = Math.max(0, Math.floor(before.size));
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const count = readSync(fd, buffer, offset, size - offset, null);
			if (count === 0) break;
			offset += count;
		}
		const after = fstatSync(fd);
		if (offset !== size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) return null;
		return buffer.toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
	}
}

function ownerAt(path: string): LockOwner | null {
	try {
		const raw = readOwnerText(path);
		if (raw === null) return null;
		const value = JSON.parse(raw) as Partial<LockOwner>;
		return Number.isSafeInteger(value.pid) && (value.pid as number) > 0 && typeof value.token === "string" && value.token.length > 0
			? { pid: value.pid!, token: value.token }
			: null;
	} catch {
		return null;
	}
}

function lockOwner(lockDir: string): LockOwner | null {
	return ownerAt(join(lockDir, "owner.json"));
}

function lockDirectoryGeneration(lockDir: string): Stats | undefined {
	assertNoSymlinkAncestors(lockDir, "dir-lock");
	try {
		const stats = lstatSync(lockDir);
		if (stats.isSymbolicLink()) throw new Error(`dir-lock refuses symlink: ${lockDir}`);
		if (!stats.isDirectory()) throw new Error(`dir-lock path is not a directory: ${lockDir}`);
		return stats;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function sameGeneration(before: Stats, after: Stats): boolean {
	return before.dev === after.dev && before.ino === after.ino && before.birthtimeMs === after.birthtimeMs;
}

function staleOwnerless(path: string): boolean {
	try {
		const stats = lstatSync(path);
		if (stats.isSymbolicLink()) return false;
		return Date.now() - stats.mtimeMs > STALE_MTIME_MS;
	} catch {
		return false;
	}
}

function recoveryClaimPath(lockDir: string): string {
	return join(lockDir, ".recovery.json");
}

/**
 * Try to become the sole stale-lock cleaner. The claim lives INSIDE lockDir, so
 * the main lock path remains occupied during recovery. If a prior recovery claim
 * was left by a dead process, remove only that claim and make the caller retry;
 * never continue a destructive action based on a stale claim observation.
 */
function acquireRecoveryClaim(lockDir: string, mine: LockOwner): boolean {
	const claim = recoveryClaimPath(lockDir);
	try {
		if (!lockDirectoryGeneration(lockDir)) return false;
		writeExclusiveOwnerFile(claim, mine);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return false;
		if (code !== "EEXIST") throw error;

		const current = ownerAt(claim);
		const stale = current ? !processAlive(current.pid) : staleOwnerless(claim);
		if (!stale) return false;
		try {
			const latest = ownerAt(claim);
			if (current && latest?.token !== current.token) return false;
			if (!current && latest) return false;
			unlinkSync(claim);
		} catch {
			/* another process cleaned/replaced the recovery claim */
		}
		return false;
	}
}

function releaseRecoveryClaim(lockDir: string, mine: LockOwner): void {
	const claim = recoveryClaimPath(lockDir);
	if (ownerAt(claim)?.token !== mine.token) return;
	try { unlinkSync(claim); } catch { /* lock directory may already be gone */ }
}

/**
 * Run `callback` while holding an exclusive lock on `lockDir`. Recovers a stale
 * lock left by a dead process (PID not alive, or an ownerless lock older than a
 * few seconds). Throws on timeout rather than proceeding unsafely.
 */
export function withDirLock<T>(
	lockDir: string,
	callback: () => T,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
): T {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
		throw new Error("dir-lock timeout must be a non-negative safe integer");
	}
	if (typeof lockDir !== "string" || lockDir.length === 0 || lockDir.includes("\0")) {
		throw new Error("dir-lock path must be a non-empty string without NUL bytes");
	}
	const targetLockDir = canonicalizeNakataAliasAncestors(lockDir);
	assertNoSymlinkAncestors(targetLockDir, "dir-lock");
	mkdirSync(dirname(targetLockDir), { recursive: true, mode: 0o700 });
	assertNoSymlinkAncestors(targetLockDir, "dir-lock");
	const deadline = Date.now() + timeoutMs;
	const mine: LockOwner = { pid: process.pid, token: randomBytes(16).toString("hex") };
	while (true) {
		try {
			mkdirSync(targetLockDir, { mode: 0o700 });
			try {
				writeExclusiveOwnerFile(join(targetLockDir, "owner.json"), mine);
			} catch (error) {
				// mkdir succeeded, so this process owns the otherwise ownerless lock.
				// Do not strand it when the owner record cannot be persisted.
				try { rmSync(targetLockDir, { recursive: true, force: true }); } catch { /* stale recovery remains the fallback */ }
				throw error;
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const generation = lockDirectoryGeneration(targetLockDir);
			if (!generation) continue;
			const current = lockOwner(targetLockDir);
			const stale = current ? !processAlive(current.pid) : Date.now() - generation.mtimeMs > STALE_MTIME_MS;
			if (stale) {
				const recoveryMine: LockOwner = { pid: process.pid, token: randomBytes(16).toString("hex") };
				let claimed = false;
				try {
					claimed = acquireRecoveryClaim(targetLockDir, recoveryMine);
					if (claimed) {
						const latestGeneration = lockDirectoryGeneration(targetLockDir);
						const latestOwner = latestGeneration ? lockOwner(targetLockDir) : null;
						const sameOwner = current
							? latestOwner?.token === current.token && !processAlive(latestOwner.pid)
							: latestOwner === null;
						const claimStillMine = ownerAt(recoveryClaimPath(targetLockDir))?.token === recoveryMine.token;
						if (latestGeneration && sameGeneration(generation, latestGeneration) && sameOwner && claimStillMine) {
							rmSync(targetLockDir, { recursive: true, force: true });
							continue;
						}
					}
				} catch (error) {
					if (error instanceof Error && error.message.startsWith("dir-lock refuses symlink:")) throw error;
					/* another process recovered/replaced it; retry below */
				} finally {
					if (claimed) releaseRecoveryClaim(targetLockDir, recoveryMine);
				}
			}
			if (Date.now() >= deadline) {
				throw new Error(`dir-lock timeout acquiring ${lockDir}`);
			}
			// Brief back-off without a busy spin.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	try {
		return callback();
	} finally {
		const stat = lstatSync(targetLockDir, { throwIfNoEntry: false });
		if (stat && !stat.isSymbolicLink() && stat.isDirectory() && lockOwner(targetLockDir)?.token === mine.token) {
			try { chmodSync(targetLockDir, 0o700); } catch { /* best effort */ }
			rmSync(targetLockDir, { recursive: true, force: true });
		}
	}
}