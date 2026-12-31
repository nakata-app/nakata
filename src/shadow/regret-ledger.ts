// Regret Ledger, Organ 5.
//
// ~/.svelka/regret-ledger/<session-uuid>.jsonl
//
// Append-only JSONL, one RegretEntry per line. Crash-safe: written with O_APPEND,
// corrupt lines are silently skipped. Mirror of src/session/store.ts patterns.

import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RegretEntry, ShadowDomain } from "./types.ts";

const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;
const MAX_COUNT_CACHE_ENTRIES = 4096;

interface StatSignature {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
}

interface SessionCountCacheEntry extends StatSignature {
  count: number;
}

export interface RegretSessionMeta {
  sessionId: string;
  mtimeMs: number;
  size: number;
}

interface InternalRegretSessionMeta extends RegretSessionMeta, StatSignature {
  path: string;
}

const sessionCountCache = new Map<string, SessionCountCacheEntry>();

function getCachedSessionCount(path: string, sig: StatSignature): number | undefined {
  const cached = sessionCountCache.get(path);
  if (!cached) return undefined;
  if (
    cached.mtimeMs === sig.mtimeMs &&
    cached.ctimeMs === sig.ctimeMs &&
    cached.size === sig.size &&
    cached.ino === sig.ino
  ) {
    return cached.count;
  }
  return undefined;
}

function setCachedSessionCount(path: string, sig: StatSignature, count: number): void {
  if (sessionCountCache.has(path)) {
    sessionCountCache.delete(path);
  } else if (sessionCountCache.size >= MAX_COUNT_CACHE_ENTRIES) {
    const oldest = sessionCountCache.keys().next().value;
    if (oldest !== undefined) sessionCountCache.delete(oldest);
  }
  sessionCountCache.set(path, {
    mtimeMs: sig.mtimeMs,
    ctimeMs: sig.ctimeMs,
    size: sig.size,
    ino: sig.ino,
    count,
  });
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** Absolute path of the regret ledger directory. */
export function ledgerDir(home: string = homedir()): string {
  return join(home, ".svelka", "regret-ledger");
}

/** Absolute path of a single regret ledger file. */
export function resolveLedgerPath(sessionId: string, home: string = homedir()): string {
  // Defense-in-depth: sessionId flows in from callers that may not validate it.
  // Reject anything but a plain id token so "../.." can't escape the ledger dir.
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error(`invalid sessionId: ${JSON.stringify(sessionId)}`);
  }
  return join(ledgerDir(home), `${sessionId}.jsonl`);
}

// ---------------------------------------------------------------------------
// Core API
// ---------------------------------------------------------------------------

/**
 * Append a single RegretEntry to the ledger file for `sessionId`.
 * Auto-creates the directory on first write. Crash-safe append.
 */
export function appendRegret(entry: RegretEntry, home: string = homedir()): void {
  const dir = ledgerDir(home);
  mkdirSync(dir, { recursive: true });
  const path = resolveLedgerPath(entry.sessionId, home);
  try {
    appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // JSON.stringify may fail for BigInt, circular refs, etc.
    // Write a sanitized fallback entry.
    const fallback: RegretEntry = {
      ...entry,
      finding: "[serialization error, entry sanitized]",
      counterfactual: { ...entry.counterfactual, context: {} },
      parentToolCall: { name: entry.parentToolCall.name, input: {} },
      divergencePath: [],
    };
    try { appendFileSync(path, JSON.stringify(fallback) + "\n", "utf8"); } catch { /* best effort */ }
  } finally {
    sessionCountCache.delete(path);
  }
}

/**
 * Read all regret entries from a session's ledger file.
 * Skips corrupt/partial lines silently. Returns empty array if file doesn't exist.
 */
export function readRegrets(sessionId: string, home: string = homedir()): RegretEntry[] {
  const path = resolveLedgerPath(sessionId, home);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const entries: RegretEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Corrupt line, skip silently.
    }
  }
  return entries;
}

function listRegretSessionMetaInternal(home: string = homedir()): InternalRegretSessionMeta[] {
  const dir = ledgerDir(home);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const results: InternalRegretSessionMeta[] = [];
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const sessionId = file.slice(0, -".jsonl".length);
    if (!SESSION_ID_RE.test(sessionId)) continue;
    const path = join(dir, file);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    results.push({
      sessionId,
      path,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
    });
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/**
 * List regret ledger session metadata sorted by mtime DESC without reading file bodies.
 */
export function listRegretSessionMeta(home: string = homedir()): RegretSessionMeta[] {
  return listRegretSessionMetaInternal(home).map(({ sessionId, mtimeMs, size }) => ({
    sessionId,
    mtimeMs,
    size,
  }));
}

/**
 * List regret ledger sessions with exact parseable entry counts and mtime.
 * Uses a stat-validated (mtimeMs, ctimeMs, size, ino) in-memory count cache.
 */
export function listRegretSessions(
  home: string = homedir(),
  opts?: { limit?: number },
): {
  sessionId: string;
  count: number;
  mtimeMs: number;
}[] {
  const limit =
    opts?.limit === undefined || !Number.isFinite(opts.limit)
      ? undefined
      : Math.max(0, Math.floor(opts.limit));
  if (limit === 0) return [];
  const metas = listRegretSessionMetaInternal(home);
  const selected = limit === undefined ? metas : metas.slice(0, limit);
  const results: { sessionId: string; count: number; mtimeMs: number }[] = [];
  for (const meta of selected) {
    // Count only parseable entries. A crash can leave a partial JSONL tail; that
    // must not inflate /shadow status or history.
    let count = getCachedSessionCount(meta.path, meta);
    if (count === undefined) {
      count = readRegrets(meta.sessionId, home).length;
      setCachedSessionCount(meta.path, meta, count);
    }
    results.push({ sessionId: meta.sessionId, count, mtimeMs: meta.mtimeMs });
  }
  return results;
}

/**
 * Query regrets across all sessions filtered by domain.
 * Returns the most recent entries first, limited to `limit`.
 */
export function queryRegretsByDomain(
  domain: ShadowDomain,
  limit: number = 20,
  home: string = homedir(),
): RegretEntry[] {
  if (limit <= 0) return [];
  const sessions = listRegretSessionMetaInternal(home);
  const entries: RegretEntry[] = [];
  for (const meta of sessions) {
    if (entries.length >= limit * 2) break; // rough early stop
    const sessionEntries = readRegrets(meta.sessionId, home);
    setCachedSessionCount(meta.path, meta, sessionEntries.length);
    for (const e of sessionEntries) {
      if (e.domain === domain) entries.push(e);
    }
  }
  entries.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return entries.slice(0, limit);
}

/**
 * Count total regrets across all sessions.
 */
export function totalRegrets(home: string = homedir()): number {
  const sessions = listRegretSessions(home);
  return sessions.reduce((sum, s) => sum + s.count, 0);
}
