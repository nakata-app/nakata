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
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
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

/**
 * List all regret ledger sessions with entry counts and mtime.
 */
export function listRegretSessions(home: string = homedir()): {
  sessionId: string;
  count: number;
  mtimeMs: number;
}[] {
  const dir = ledgerDir(home);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const results: { sessionId: string; count: number; mtimeMs: number }[] = [];
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const sessionId = file.replace(/\.jsonl$/, "");
    const path = join(dir, file);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    // Count only parseable entries. A crash can leave a partial JSONL tail; that
    // must not inflate /shadow status or history.
    const count = readRegrets(sessionId, home).length;
    results.push({ sessionId, count, mtimeMs: stat.mtimeMs });
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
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
  const sessions = listRegretSessions(home);
  const entries: RegretEntry[] = [];
  for (const { sessionId } of sessions) {
    if (entries.length >= limit * 2) break; // rough early stop
    const sessionEntries = readRegrets(sessionId, home);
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
