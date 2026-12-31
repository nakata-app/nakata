import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, type BigIntStats, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { assertPrivateMetadataPath } from "./private-metadata-path.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";

export type AdaptiveCursorSource = "live_conversation" | "git_history" | "historical_session" | "imported_session";
export interface AdaptiveCursorUpdate { source: AdaptiveCursorSource; identity: string; cursor: string }
export interface AdaptiveCursorSnapshot {
  cursor(source: AdaptiveCursorSource, identity: string): string | undefined;
  processed(source: AdaptiveCursorSource, identity: string, expectedCursor: string): boolean;
}
interface CursorFile { version: 1; cursors: Record<string, string> }
interface CursorLockOwner { pid: number; token: string }
interface CursorStatStamp { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
interface CachedCursorFile { stamp: CursorStatStamp; cursors: Readonly<Record<string, string>> }
interface CachedMergedCursors { activeStamp: CursorStatStamp; legacyStamp: CursorStatStamp; cursors: Readonly<Record<string, string>> }
const CURSOR_LOCK_WAIT_MS = 2_000;
const OWNERLESS_LOCK_STALE_MS = 30_000;
const MAX_CURSOR_LOCK_OWNER_BYTES = 4 * 1024;
const MAX_CURSOR_CACHE_ENTRIES = 64;
const EMPTY_CURSORS: Readonly<Record<string, string>> = Object.freeze({});
const CURSOR_FILE_CACHE = new Map<string, CachedCursorFile>();
const MERGED_CURSOR_CACHE = new Map<string, CachedMergedCursors>();
function path(home: string): string { return join(resolveNakataStateDir(home), "corrections", "adaptive-cursors.json"); }
function key(source: AdaptiveCursorSource, identity: string): string { return `${source}:${createHash("sha256").update(identity).digest("hex")}`; }
function empty(): CursorFile { return { version: 1, cursors: {} }; }
function validCursorFile(value: unknown): value is CursorFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !record.cursors || typeof record.cursors !== "object" || Array.isArray(record.cursors)) return false;
  return Object.values(record.cursors as Record<string, unknown>).every((cursor) => typeof cursor === "string");
}
function sameCursorStatStamp(a: CursorStatStamp, b: CursorStatStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function statCursorTarget(target: string): { ok: true; stamp: CursorStatStamp | null } | { ok: false } {
  let st: BigIntStats | undefined;
  try {
    st = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return { ok: true, stamp: null };
    throw error;
  }
  if (!st) return { ok: true, stamp: null };
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false };
  return { ok: true, stamp: { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs } };
}
function invalidateCursorCache(target: string): void {
  const resolved = resolve(target);
  CURSOR_FILE_CACHE.delete(resolved);
  for (const mergedKey of MERGED_CURSOR_CACHE.keys()) {
    if (mergedKey.startsWith(`${resolved}\0`) || mergedKey.endsWith(`\0${resolved}`)) {
      MERGED_CURSOR_CACHE.delete(mergedKey);
    }
  }
}
function setBoundedCache<K, V>(cache: Map<K, V>, cacheKey: K, value: V): void {
  if (cache.has(cacheKey)) cache.delete(cacheKey);
  else if (cache.size >= MAX_CURSOR_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, value);
}
function readAtUncached(home: string): CursorFile | undefined {
  const target = path(home);
  assertPrivateMetadataPath(home, target);
  if (!existsSync(target)) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(target, "utf8"));
    return validCursorFile(value) ? value : empty();
  } catch {
    return empty();
  }
}
function readAtCached(home: string): { target: string; stamp: CursorStatStamp | null; cursors: Readonly<Record<string, string>> | undefined } {
  const target = path(home);
  assertPrivateMetadataPath(home, target);
  const resolved = resolve(target);
  const beforeStat = statCursorTarget(resolved);
  if (!beforeStat.ok) {
    invalidateCursorCache(resolved);
    const file = readAtUncached(home);
    return { target: resolved, stamp: null, cursors: file?.cursors };
  }
  if (beforeStat.stamp === null) {
    invalidateCursorCache(resolved);
    return { target: resolved, stamp: null, cursors: undefined };
  }
  const cached = CURSOR_FILE_CACHE.get(resolved);
  if (cached && sameCursorStatStamp(cached.stamp, beforeStat.stamp)) {
    CURSOR_FILE_CACHE.delete(resolved);
    CURSOR_FILE_CACHE.set(resolved, cached);
    return { target: resolved, stamp: beforeStat.stamp, cursors: cached.cursors };
  }
  let parsedCursors: Record<string, string>;
  try {
    const value: unknown = JSON.parse(readFileSync(resolved, "utf8"));
    parsedCursors = validCursorFile(value) ? value.cursors : {};
  } catch {
    parsedCursors = {};
  }
  const afterStat = statCursorTarget(resolved);
  if (afterStat.ok && afterStat.stamp !== null && sameCursorStatStamp(beforeStat.stamp, afterStat.stamp)) {
    setBoundedCache(CURSOR_FILE_CACHE, resolved, { stamp: afterStat.stamp, cursors: parsedCursors });
  }
  return { target: resolved, stamp: beforeStat.stamp, cursors: parsedCursors };
}
function loadReadOnlyCursors(home?: string): Readonly<Record<string, string>> {
  if (home !== undefined) return readAtCached(home).cursors ?? EMPTY_CURSORS;
  const activeHome = runtimeHome();
  const current = readAtCached(activeHome);
  const legacyHome = homedir();
  if (activeHome === legacyHome) return current.cursors ?? EMPTY_CURSORS;
  let legacy: ReturnType<typeof readAtCached> | undefined;
  try {
    legacy = readAtCached(legacyHome);
  } catch {
    // Legacy state is migration-only. A redirected legacy path must never poison
    // an otherwise valid profile-local cursor namespace.
    legacy = undefined;
  }
  if (!legacy?.cursors) return current.cursors ?? EMPTY_CURSORS;
  if (!current.cursors) return legacy.cursors;
  if (current.stamp !== null && legacy.stamp !== null) {
    const mergedKey = `${current.target}\0${legacy.target}`;
    const cached = MERGED_CURSOR_CACHE.get(mergedKey);
    if (cached && sameCursorStatStamp(cached.activeStamp, current.stamp) && sameCursorStatStamp(cached.legacyStamp, legacy.stamp)) {
      MERGED_CURSOR_CACHE.delete(mergedKey);
      MERGED_CURSOR_CACHE.set(mergedKey, cached);
      return cached.cursors;
    }
    const merged = { ...legacy.cursors, ...current.cursors };
    setBoundedCache(MERGED_CURSOR_CACHE, mergedKey, { activeStamp: current.stamp, legacyStamp: legacy.stamp, cursors: merged });
    return merged;
  }
  return { ...legacy.cursors, ...current.cursors };
}
function loadUncachedForWrite(home?: string): CursorFile {
  if (home !== undefined) return readAtUncached(home) ?? empty();
  const activeHome = runtimeHome();
  const current = readAtUncached(activeHome);
  const legacyHome = homedir();
  if (activeHome === legacyHome) return current ?? empty();
  let legacy: CursorFile | undefined;
  try {
    legacy = readAtUncached(legacyHome);
  } catch {
    legacy = undefined;
  }
  if (!legacy) return current ?? empty();
  if (!current) return legacy;
  // New runtime-local checkpoints win. Carrying forward untouched legacy keys
  // avoids replaying old git/session evidence after profile/runtime-home upgrade;
  // the next write atomically materializes the merged state under runtimeHome().
  return { version: 1, cursors: { ...legacy.cursors, ...current.cursors } };
}
function fsyncFile(file: string): void { const fd = openSync(file, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function fsyncDir(dir: string): void { try { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* unsupported directory fsync is best-effort */ } }
function readLockOwnerText(lock: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(lock, "r");
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > MAX_CURSOR_LOCK_OWNER_BYTES) return undefined;
    const size = Math.max(0, Math.floor(before.size));
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, buffer, offset, size - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (offset !== size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) return undefined;
    return buffer.toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}
function lockOwner(lock: string): CursorLockOwner | undefined {
  try {
    const raw = readLockOwnerText(lock);
    if (raw === undefined) return undefined;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    return Number.isSafeInteger(record.pid) && (record.pid as number) > 0 && typeof record.token === "string" && record.token.length > 0
      ? { pid: record.pid as number, token: record.token }
      : undefined;
  } catch {
    return undefined;
  }
}
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function sameGeneration(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.birthtimeMs === after.birthtimeMs;
}
function recoveryPath(lock: string): string { return `${lock}.recovery`; }
function recoveryOwner(lock: string): CursorLockOwner | undefined { return lockOwner(recoveryPath(lock)); }
function acquireRecoveryClaim(lock: string, mine: CursorLockOwner): boolean {
  const claim = recoveryPath(lock);
  let fd: number | undefined;
  try {
    fd = openSync(claim, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(mine));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    return true;
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
      try { unlinkSync(claim); } catch { /* best effort */ }
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") throw error;
    const current = recoveryOwner(lock);
    let stale = current ? !processAlive(current.pid) : false;
    if (!current) {
      try { stale = Date.now() - statSync(claim).mtimeMs > OWNERLESS_LOCK_STALE_MS; }
      catch { stale = false; }
    }
    if (!stale) return false;
    try {
      const latest = recoveryOwner(lock);
      if (current && latest?.token !== current.token) return false;
      if (!current && latest) return false;
      unlinkSync(claim);
    } catch {
      /* another process cleaned/replaced the recovery claim */
    }
    return false;
  }
}
function releaseRecoveryClaim(lock: string, mine: CursorLockOwner): void {
  if (recoveryOwner(lock)?.token !== mine.token) return;
  try { unlinkSync(recoveryPath(lock)); } catch { /* already removed */ }
}
function withCursorLock<T>(target: string, fn: () => T): T {
  const lock = `${target}.lock`;
  const mine: CursorLockOwner = { pid: process.pid, token: randomBytes(16).toString("hex") };
  const deadline = Date.now() + CURSOR_LOCK_WAIT_MS;

  while (true) {
    let fd: number | undefined;
    try {
      fd = openSync(lock, "wx", 0o600);
      writeFileSync(fd, JSON.stringify(mine));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      break;
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* best effort */ }
        try { unlinkSync(lock); } catch { /* best effort */ }
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;

      let generation: Stats | undefined;
      try { generation = statSync(lock); } catch { /* lock vanished: retry */ }
      if (!generation) continue;
      const current = lockOwner(lock);
      const stale = current ? !processAlive(current.pid) : Date.now() - generation.mtimeMs > OWNERLESS_LOCK_STALE_MS;
      if (stale) {
        const recoveryMine: CursorLockOwner = { pid: process.pid, token: randomBytes(16).toString("hex") };
        let claimed = false;
        try {
          claimed = acquireRecoveryClaim(lock, recoveryMine);
          if (claimed) {
            let latestGeneration: Stats | undefined;
            try { latestGeneration = statSync(lock); } catch { /* vanished */ }
            const latest = latestGeneration ? lockOwner(lock) : undefined;
            const sameOwner = current
              ? latest?.token === current.token && !processAlive(latest.pid)
              : latest === undefined;
            const claimStillMine = recoveryOwner(lock)?.token === recoveryMine.token;
            if (latestGeneration && sameGeneration(generation, latestGeneration) && sameOwner && claimStillMine) {
              unlinkSync(lock);
              continue;
            }
          }
        } catch {
          // Another process recovered/replaced it; retry until the bounded deadline.
        } finally {
          if (claimed) releaseRecoveryClaim(lock, recoveryMine);
        }
      }
      if (Date.now() >= deadline) throw new Error("adaptive cursor lock timeout");
      sleep(10);
    }
  }

  try {
    return fn();
  } finally {
    // Never unlink a successor's lock after a stale-recovery race.
    if (lockOwner(lock)?.token === mine.token) {
      try { unlinkSync(lock); } catch { /* already removed */ }
    }
  }
}
function prepareCursorTarget(home?: string): { activeHome: string; target: string; dir: string } {
  const activeHome = home ?? runtimeHome();
  const target = path(activeHome);
  const dir = dirname(target);
  assertPrivateMetadataPath(activeHome, target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateMetadataPath(activeHome, target);
  chmodSync(dir, 0o700);
  return { activeHome, target, dir };
}
function writeCursorFile(target: string, dir: string, state: CursorFile): void {
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fsyncFile(temp);
  renameSync(temp, target);
  chmodSync(target, 0o600);
  fsyncDir(dir);
}
export function loadAdaptiveCursorSnapshot(home?: string): AdaptiveCursorSnapshot {
  const cursors = loadReadOnlyCursors(home);
  return {
    cursor(source: AdaptiveCursorSource, identity: string): string | undefined {
      const k = key(source, identity);
      return Object.hasOwn(cursors, k) ? cursors[k] : undefined;
    },
    processed(source: AdaptiveCursorSource, identity: string, expectedCursor: string): boolean {
      const k = key(source, identity);
      return (Object.hasOwn(cursors, k) ? cursors[k] : undefined) === expectedCursor;
    },
  };
}
export function adaptiveCursor(source: AdaptiveCursorSource, identity: string, home?: string): string | undefined {
  const cursors = loadReadOnlyCursors(home);
  const k = key(source, identity);
  return Object.hasOwn(cursors, k) ? cursors[k] : undefined;
}
export function adaptiveCursorProcessed(source: AdaptiveCursorSource, identity: string, cursor: string, home?: string): boolean { return adaptiveCursor(source, identity, home) === cursor; }

/** Atomically apply one or more cursor checkpoints under a single read-modify-write lock. */
export function setAdaptiveCursors(updates: AdaptiveCursorUpdate[], home?: string): void {
  if (!updates.length) return;
  const { activeHome, target, dir } = prepareCursorTarget(home);
  withCursorLock(target, () => {
    invalidateCursorCache(target);
    try {
      assertPrivateMetadataPath(activeHome, target);
      const state = loadUncachedForWrite(home);
      for (const update of updates) state.cursors[key(update.source, update.identity)] = update.cursor;
      writeCursorFile(target, dir, state);
    } finally {
      invalidateCursorCache(target);
    }
  });
}

export function setAdaptiveCursor(source: AdaptiveCursorSource, identity: string, cursor: string, home?: string): void {
  setAdaptiveCursors([{ source, identity, cursor }], home);
}

/**
 * Compare-and-set one cursor under the same inter-process lock used by normal
 * writes. This is used for best-effort discovery rollback: a failed worker may
 * restore its own progress hint only if no concurrent worker has advanced that
 * cursor since the worker observed it.
 */
export function compareAndSetAdaptiveCursor(
  source: AdaptiveCursorSource,
  identity: string,
  expected: string | undefined,
  cursor: string,
  home?: string,
): boolean {
  const { activeHome, target, dir } = prepareCursorTarget(home);
  return withCursorLock(target, () => {
    invalidateCursorCache(target);
    try {
      assertPrivateMetadataPath(activeHome, target);
      const state = loadUncachedForWrite(home);
      const cursorKey = key(source, identity);
      if (state.cursors[cursorKey] !== expected) return false;
      state.cursors[cursorKey] = cursor;
      writeCursorFile(target, dir, state);
      return true;
    } finally {
      invalidateCursorCache(target);
    }
  });
}
