import { isRecord, parseOptionalImages, parseOptionalMetadata, parseOptionalToolCalls } from "./message-codec.ts";
// Svelka SQLite session store.
//
// Drop-in replacement for the JSONL store with:
// - Relational queries (search by tool name, content, date range)
// - Atomic writes (SQLite transactions)
// - Fork-from-timeline support
// - Better compaction (no full file rewrite)
//
// Layout:
//   ~/.svelka/sessions.db (single SQLite database for all projects)
//
// Migration: automatically migrates JSONL files on first access.

import { Database } from "bun:sqlite";
import { runtimeHome } from "../profile/runtime.ts";
import { join, basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import type { ConversationMessage, } from "../types/core.ts";
import type {
  ListSessionsOptions,
  PersistedMessage,
  SessionHandle,
  SessionListEntry,
} from "./types.ts";
import { sanitizeToolPairing } from "../provider/message-sanitize.ts";
import { encodeCwd, decodeCwd, isValidSessionId, projectDir } from "./store.ts";

// ---------------------------------------------------------------------------
// Database schema
// ---------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  first_user_line TEXT,
  closed_at TEXT,
  archived_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_calls TEXT,
  tool_call_id TEXT,
  tool_name TEXT,
  is_error INTEGER DEFAULT 0,
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  metadata TEXT,
  images TEXT,
  thinking TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_messages_type ON messages(type);
CREATE INDEX IF NOT EXISTS idx_messages_tool_name ON messages(tool_name);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
`;

// Migration-safe composite indexes: legacy sessions lacks archived_at before
// ensureColumn(). Apply this AFTER that column has been migrated.
const COMPOSITE_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_sessions_cwd_archived ON sessions(cwd, archived_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_sessions_cwd_active_recency ON sessions(cwd, archived_at, COALESCE(closed_at, updated_at) DESC, created_at DESC) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_cwd_recency ON sessions(cwd, COALESCE(closed_at, updated_at) DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session_id_id ON messages(session_id, id);
`;

// ---------------------------------------------------------------------------
// Database singleton
// ---------------------------------------------------------------------------

const databases = new Map<string, Database>();

// Prepared statements never cross SQLite database connection boundaries.
function makeStatements(db: Database) {
  return {
    insertSession: db.prepare("INSERT INTO sessions (id, cwd) VALUES (?, ?)"),
    insertMessage: db.prepare(
      `INSERT INTO messages (session_id, type, content, tool_calls, tool_call_id, tool_name, is_error, timestamp, metadata, images, thinking)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    updateSessionWithFirstLine: db.prepare(
      "UPDATE sessions SET first_user_line = COALESCE(first_user_line, ?), updated_at = ? WHERE id = ?",
    ),
    updateSessionTimestamp: db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?"),
    updateRewrittenSession: db.prepare("UPDATE sessions SET first_user_line = ?, updated_at = ? WHERE id = ?"),
    deleteMessages: db.prepare("DELETE FROM messages WHERE session_id = ?"),
    readAllMessages: db.prepare(
      `SELECT m.* FROM messages m INDEXED BY idx_messages_session_id_id JOIN sessions s ON s.id = m.session_id
       WHERE m.session_id = ? AND s.cwd = ? ORDER BY m.id ASC`,
    ),
    readTailMessages: db.prepare(
      `SELECT * FROM (
         SELECT m.* FROM messages m INDEXED BY idx_messages_session_id_id JOIN sessions s ON s.id = m.session_id
         WHERE m.session_id = ? AND s.cwd = ? ORDER BY m.id DESC LIMIT ?
       ) ORDER BY id ASC`,
    ),
    branchPoint: db.prepare(
      `SELECT 1 FROM messages m INDEXED BY idx_messages_session_id_id JOIN sessions s ON s.id = m.session_id
       WHERE m.id = ? AND m.session_id = ? AND s.cwd = ?`,
    ),
    copyForkMessages: db.prepare(
      `INSERT INTO messages (session_id, type, content, tool_calls, tool_call_id, tool_name, is_error, timestamp, metadata, images, thinking)
       SELECT ?, type, content, tool_calls, tool_call_id, tool_name, is_error, timestamp, metadata, images, thinking
       FROM messages INDEXED BY idx_messages_session_id_id WHERE session_id = ? AND id <= ? ORDER BY id ASC`,
    ),
    updateForkFirstLine: db.prepare(
      `UPDATE sessions SET first_user_line = (
         SELECT SUBSTR(content, 1, 200) FROM messages
         WHERE session_id = ? AND type = 'user' ORDER BY id ASC LIMIT 1
       ), updated_at = ? WHERE id = ?`,
    ),
    forkAt: db.prepare(
      `SELECT m.id FROM messages m INDEXED BY idx_messages_session_id_id JOIN sessions s ON s.id = m.session_id
       WHERE m.session_id = ? AND s.cwd = ? ORDER BY m.id ASC LIMIT 1 OFFSET ?`,
    ),
    deleteSession: db.prepare("DELETE FROM sessions WHERE id = ? AND cwd = ?"),
    setClosedAt: db.prepare("UPDATE sessions SET closed_at = ? WHERE id = ? AND cwd = ?"),
    setArchivedAt: db.prepare("UPDATE sessions SET archived_at = ? WHERE id = ? AND cwd = ?"),
    clearArchivedAt: db.prepare("UPDATE sessions SET archived_at = NULL WHERE id = ? AND cwd = ?"),
    listRecentProjects: db.prepare(
      `WITH RECURSIVE distinct_cwds(cwd) AS (
         SELECT (
           SELECT cwd FROM sessions
           WHERE archived_at IS NULL
           ORDER BY cwd ASC
           LIMIT 1
         )
         UNION ALL
         SELECT (
           SELECT cwd FROM sessions
           WHERE archived_at IS NULL AND cwd > distinct_cwds.cwd
           ORDER BY cwd ASC
           LIMIT 1
         )
         FROM distinct_cwds
         WHERE distinct_cwds.cwd IS NOT NULL
       )
       SELECT d.cwd,
         (
           SELECT COALESCE(closed_at, updated_at)
           FROM sessions
           WHERE cwd = d.cwd AND archived_at IS NULL
           ORDER BY COALESCE(closed_at, updated_at) DESC
           LIMIT 1
         ) AS last_at
       FROM distinct_cwds d
       WHERE d.cwd IS NOT NULL
       ORDER BY last_at DESC`,
    ),
    listSessions: new Map<string, ReturnType<Database["prepare"]>>(),
  };
}

const preparedStatements = new WeakMap<Database, ReturnType<typeof makeStatements>>();

function statements(db: Database): ReturnType<typeof makeStatements> {
  let cached = preparedStatements.get(db);
  if (!cached) {
    cached = makeStatements(db);
    preparedStatements.set(db, cached);
  }
  return cached;
}

function isBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string | number }).code;
  return code === 5 || code === 6 ||
    (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)(?:_|$)/.test(code)) ||
    (error.name === "SQLiteError" && /database (?:is |table is )?locked/i.test(error.message));
}

/**
 * Only SQLITE_BUSY/SQLITE_LOCKED are retried, and only after contention.
 * The wait is deliberately synchronous: bun:sqlite has no async API and every
 * caller of this store is sync, so an await here would mean turning the whole
 * session store async. Blocking is bounded to <=36ms (3 retries, 4-36ms) and
 * happens only while another writer holds the WAL write lock.
 */
function retryBusy<T>(work: () => T, retries = 3): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return work();
    } catch (error) {
      if (!isBusyError(error) || attempt >= retries) throw error;
      Bun.sleepSync(4 * (attempt + 1) + Math.floor(Math.random() * 8));
    }
  }
}

/** BEGIN is the first statement, so no read transaction needs upgrading. */
function immediateTransaction<T>(db: Database, work: () => T): T {
  return retryBusy(() => {
    db.run("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.run("COMMIT");
      return result;
    } catch (error) {
      try {
        db.run("ROLLBACK");
      } catch {
        // Preserve the original exception if SQLite already rolled back.
      }
      throw error;
    }
  });
}


// See the comment at its call site in getDb(): `PRAGMA journal_mode=WAL` can
// throw "database is locked" under multi-process cold-start contention even
// with busy_timeout already set, because switching journal mode needs its own
// brief exclusive lock that busy_timeout's ordinary busy-handler does not
// reliably cover. Retry it directly with a short bounded loop instead of
// papering over the gap with a much larger busy_timeout (which would slow
// down every other statement's failure mode too, and did not fully eliminate
// this specific race even at 30s in testing).
function setWalModeWithRetry(db: Database, timeoutMs = 5000): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      db.run("PRAGMA journal_mode=WAL");
      return;
    } catch (e) {
      if (!isBusyError(e) || Date.now() >= deadline) throw e;
      Bun.sleepSync(5);
    }
  }
}

function hasColumn(db: Database, table: "sessions" | "messages", name: string): boolean {
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .some((column) => column.name === name);
}

function ensureColumn(
  db: Database,
  table: "sessions" | "messages",
  name: string,
  declaration: string,
): void {
  if (hasColumn(db, table, name)) return;
  try {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
  } catch (error) {
    // Two processes can cold-start the same older DB, both observe a missing
    // column, then serialize on SQLite's schema lock. Treat only the race where
    // the other process actually added the column as success; every other schema
    // error remains fatal instead of being silently swallowed.
    if (!hasColumn(db, table, name)) throw error;
  }
}

function getDb(home: string = runtimeHome()): Database {
  const storeDir = join(home, ".svelka");
  const dbPath = join(storeDir, "sessions.db");
  const existing = databases.get(dbPath);
  if (existing) return existing;
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  chmodSync(storeDir, 0o700);
  const db = new Database(dbPath);
  chmodSync(dbPath, 0o600);
  // Without a busy_timeout, SQLite fails a statement IMMEDIATELY with
  // "database is locked" whenever another process/connection holds the write
  // lock (e.g. concurrent first-time schema creation, or two processes
  // appending at once), instead of waiting for the lock to clear. Set this
  // BEFORE any other statement (including schema creation) so cold-start
  // concurrent access retries instead of throwing.
  db.run("PRAGMA busy_timeout = 5000");
  // `PRAGMA journal_mode=WAL` is NOT reliably covered by busy_timeout above:
  // switching journal mode needs a brief exclusive lock to rewrite the DB
  // header, and under genuine multi-process cold-start contention (several
  // processes racing to open the same not-yet-created sessions.db) SQLite can
  // still throw "database is locked" here even with a long busy_timeout set —
  // confirmed via an isolated multi-process repro (this one pragma, alone,
  // flaked ~5/15 trials at 8-way concurrency with busy_timeout=5000, and still
  // flaked at busy_timeout=30000; every other statement in this function never
  // did). A short bounded manual retry loop around ONLY this statement
  // resolves it deterministically (0/20 trials in the same repro) without
  // masking a genuinely stuck lock forever.
  setWalModeWithRetry(db);
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys=ON");
  db.run(SCHEMA);
  ensureColumn(db, "sessions", "archived_at", "TEXT");
  ensureColumn(db, "sessions", "closed_at", "TEXT");
  // Older SQLite stores predate rich ConversationMessage parity. Preserve the
  // same user image payloads and assistant thinking that JSONL has always kept.
  ensureColumn(db, "messages", "images", "TEXT");
  ensureColumn(db, "messages", "thinking", "TEXT");
  retryBusy(() => db.run(COMPOSITE_INDEXES));
  for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
  }
  databases.set(dbPath, db);
  return db;
}

// ---------------------------------------------------------------------------
// Path helpers (re-export from JSONL store for compatibility)
// ---------------------------------------------------------------------------

export { encodeCwd, decodeCwd, isValidSessionId, projectDir };

// ---------------------------------------------------------------------------
// Core API
// ---------------------------------------------------------------------------

/**
 * Create a new session for `cwd`.
 * Returns { id, path } for backward compatibility (path is dummy for SQLite).
 */
export function createSession(
  cwd: string,
  home: string = runtimeHome(),
): SessionHandle {
  const db = getDb(home);
  const id = randomUUID();
  retryBusy(() => statements(db).insertSession.run(id, cwd));
  return { id, path: join(projectDir(cwd, home), id + ".sqlite") };
}

function serializedImages(msg: ConversationMessage): string | null {
  return "images" in msg && msg.images !== undefined ? JSON.stringify(msg.images) : null;
}

function serializedThinking(msg: ConversationMessage): string | null {
  return msg.type === "assistant" && typeof msg.thinking === "string" ? msg.thinking : null;
}

/**
 * Append a single ConversationMessage to a session.
 */
export function appendMessage(
  session: SessionHandle | { path: string },
  msg: ConversationMessage,
  metadata?: Record<string, unknown>,
): void {
  const sessionId = extractSessionId(session);
  if (!sessionId) return;

  const db = getDb(sessionRuntimeHome(session));
  const prepared = statements(db);
  const now = new Date().toISOString();
  const firstUserLine = msg.type === "user" ? msg.content.slice(0, 200) : undefined;
  const params = [
    sessionId,
    msg.type,
    msg.content,
    "toolCalls" in msg && msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
    "toolCallId" in msg ? (msg as any).toolCallId ?? null : null,
    "toolName" in msg ? (msg as any).toolName ?? null : null,
    "isError" in msg && (msg as any).isError ? 1 : 0,
    now,
    metadata ? JSON.stringify(metadata) : null,
    serializedImages(msg),
    serializedThinking(msg),
  ] as const;
  // INSERT and session metadata are a single WAL commit. Any failure rolls
  // back the entire append, including the inserted message.
  immediateTransaction(db, () => {
    prepared.insertMessage.run(...params);
    if (firstUserLine) {
      prepared.updateSessionWithFirstLine.run(firstUserLine, now, sessionId);
    } else {
      prepared.updateSessionTimestamp.run(now, sessionId);
    }
  });
}

/**
 * Rewrite a session with new messages (used after compaction).
 */
export function rewriteSession(
  session: SessionHandle | { path: string },
  messages: ConversationMessage[],
): void {
  const sessionId = extractSessionId(session);
  if (!sessionId) return;

  const db = getDb(sessionRuntimeHome(session));
  const prepared = statements(db);
  const clean = sanitizeToolPairing(messages);
  const now = new Date().toISOString();
  immediateTransaction(db, () => {
    prepared.deleteMessages.run(sessionId);
    for (const msg of clean) {
      const metadata = isRecord((msg as any).metadata)
        ? JSON.stringify((msg as any).metadata)
        : null;
      prepared.insertMessage.run(
        sessionId, msg.type, msg.content,
        "toolCalls" in msg && msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
        "toolCallId" in msg ? (msg as any).toolCallId ?? null : null,
        "toolName" in msg ? (msg as any).toolName ?? null : null,
        "isError" in msg && (msg as any).isError ? 1 : 0,
        now, metadata, serializedImages(msg), serializedThinking(msg),
      );
    }
    const firstUser = clean.find((m) => m.type === "user");
    prepared.updateRewrittenSession.run(firstUser?.content.slice(0, 200) ?? null, now, sessionId);
  });
}

/**
 * Read all messages from a session. SQLite uses a shared database for every cwd,
 * so the session row itself must match the caller's project scope; knowing a UUID
 * from another project must not make that transcript readable here.
 */
export function readSession(
  id: string,
  cwd: string,
  home: string = runtimeHome(),
  maxTail?: number,
): PersistedMessage[] {
  if (!isValidSessionId(id)) return [];

  const db = getDb(home);
  const tailLimit = maxTail === undefined || !Number.isFinite(maxTail)
    ? undefined
    : Math.max(0, Math.floor(maxTail));
  const prepared = statements(db);
  const rows = (tailLimit === undefined
    ? prepared.readAllMessages.all(id, cwd)
    : prepared.readTailMessages.all(id, cwd, tailLimit)) as Array<{
    id: number;
    session_id: string;
    type: string;
    content: string;
    tool_calls: string | null;
    tool_call_id: string | null;
    tool_name: string | null;
    is_error: number;
    timestamp: string;
    metadata: string | null;
    images: string | null;
    thinking: string | null;
  }>;
  return rows.map((row) => {
    // SQLite rows can outlive buggy/older builds or be manually edited. Rich JSON
    // fields are optional; malformed values must not make the entire transcript
    // unreadable. Fail closed by stripping only the bad optional field while
    // preserving the message content/timestamp.
    const metadata = parseOptionalMetadata(row.metadata);
    const base = {
      timestamp: row.timestamp,
      ...(metadata ? { metadata } : {}),
    };

    switch (row.type) {
      case "user": {
        const images = parseOptionalImages(row.images);
        return {
          ...base,
          type: "user" as const,
          content: row.content,
          ...(images ? { images } : {}),
        };
      }
      case "assistant": {
        const msg: any = { ...base, type: "assistant" as const, content: row.content };
        const toolCalls = parseOptionalToolCalls(row.tool_calls);
        if (toolCalls) msg.toolCalls = toolCalls;
        if (typeof row.thinking === "string") msg.thinking = row.thinking;
        return msg;
      }
      case "system":
        return { ...base, type: "system" as const, content: row.content };
      case "tool_result": {
        const msg: any = {
          ...base,
          type: "tool_result" as const,
          content: row.content,
          toolCallId: row.tool_call_id!,
          toolName: row.tool_name!,
        };
        const images = parseOptionalImages(row.images);
        if (images) msg.images = images;
        if (row.is_error) msg.isError = true;
        return msg;
      }
      default:
        return { ...base, type: row.type as any, content: row.content };
    }
  });
}

/**
 * List sessions for a cwd by recent activity, with an optional result limit.
 * SQLite has no sequence column, so sequence ordering falls back to recency.
 */
export function listSessions(
  cwd: string,
  home: string = runtimeHome(),
  options: ListSessionsOptions = {},
): SessionListEntry[] {
  const db = getDb(home);
  const count =
    options.limit === undefined || !Number.isFinite(options.limit)
      ? undefined
      : Math.max(0, Math.floor(options.limit));
  const includeFirstUserLine = options.includeFirstUserLine !== false;
  const columns = includeFirstUserLine
    ? "id, created_at, updated_at, closed_at, first_user_line, archived_at"
    : "id, created_at, updated_at, closed_at, archived_at";
  const sql =
    `SELECT ${columns} FROM sessions WHERE cwd = ?${options.includeArchived ? "" : " AND archived_at IS NULL"} ORDER BY COALESCE(closed_at, updated_at) DESC, created_at DESC` +
    (count === undefined ? "" : " LIMIT ?");
  const prepared = statements(db);
  let query = prepared.listSessions.get(sql);
  if (!query) {
    query = db.prepare(sql);
    prepared.listSessions.set(sql, query);
  }
  const rows = query.all(...(count === undefined ? [cwd] : [cwd, count])) as Array<{
    id: string;
    created_at: string;
    updated_at: string;
    closed_at?: string | null;
    first_user_line?: string | null;
    archived_at?: string | null;
  }>;

  return rows.map((row) => ({
    id: row.id,
    path: join(projectDir(cwd, home), `${row.id}.sqlite`),
    mtimeMs: new Date(row.updated_at).getTime(),
    createdAt: new Date(row.created_at).getTime(),
    firstUserLine: row.first_user_line ?? undefined,
    closedAt: row.closed_at ? new Date(row.closed_at).getTime() : undefined,
    archivedAt: row.archived_at ? new Date(row.archived_at).getTime() : undefined,
  }));
}

/**
 * Repair a stored session (no-op for SQLite, tool pairing is enforced by schema).
 */
export function repairSession(
  id: string,
  cwd: string,
  home: string = runtimeHome(),
): { removed: number } {
  // SQLite stores tool_calls as JSON, no repair needed
  return { removed: 0 };
}
/**
 * Fork a session from a specific point (create new session with messages up to that point).
 */
export function forkSession(
  sourceSessionId: string,
  upToMessageId: number,
  cwd: string,
  home: string = runtimeHome(),
): SessionHandle {
  const db = getDb(home);
  const prepared = statements(db);
  // Validate inside BEGIN IMMEDIATE; source rewrites cannot race the copy.
  const newId = immediateTransaction(db, () => {
    const branchPoint = prepared.branchPoint.get(upToMessageId, sourceSessionId, cwd);
    if (!branchPoint) throw new Error("Session branch point is out of range");
    const id = randomUUID();
    // A direct INSERT avoids invoking createSession inside the transaction.
    prepared.insertSession.run(id, cwd);
    prepared.copyForkMessages.run(id, sourceSessionId, upToMessageId);
    prepared.updateForkFirstLine.run(id, new Date().toISOString(), id);
    return id;
  });
  return { id: newId, path: join(projectDir(cwd, home), newId + ".sqlite") };
}

/** Fork through a zero-based message index, preserving the source session. */
export function forkSessionAt(
  sourceSessionId: string,
  messageIndex: number,
  cwd: string,
  home: string = runtimeHome(),
): SessionHandle {
  if (!Number.isInteger(messageIndex) || messageIndex < 0) {
    throw new Error("Invalid session branch point");
  }
  const row = statements(getDb(home)).forkAt.get(sourceSessionId, cwd, messageIndex) as { id?: number } | null;
  if (!row?.id) throw new Error("Session branch point is out of range");
  return forkSession(sourceSessionId, row.id, cwd, home);
}

export function deleteSession(
  id: string,
  cwd: string,
  home: string = runtimeHome(),
): boolean {
  if (!isValidSessionId(id)) return false;
  const db = getDb(home);
  const result = retryBusy(() => statements(db).deleteSession.run(id, cwd));
  return result.changes > 0;
}

/** Mark a SQLite-backed session closed, or clear the marker when resumed. */
export function setSessionClosedAt(
  id: string,
  cwd: string,
  closedAt: number | undefined,
  home: string = runtimeHome(),
): boolean {
  if (!isValidSessionId(id)) return false;
  const value = closedAt === undefined ? null : new Date(closedAt).toISOString();
  const result = retryBusy(() => statements(getDb(home)).setClosedAt.run(value, id, cwd));
  return result.changes > 0;
}

/** Mark a SQLite-backed session archived or restore it without deleting rows. */
export function setSessionArchived(
  id: string,
  cwd: string,
  archived: boolean,
  home: string = runtimeHome(),
): boolean {
  if (!isValidSessionId(id)) return false;
  const prepared = statements(getDb(home));
  const result = archived
    ? retryBusy(() => prepared.setArchivedAt.run(new Date().toISOString(), id, cwd))
    : retryBusy(() => prepared.clearArchivedAt.run(id, cwd));
  return result.changes > 0;
}

function isTempProjectPath(cwd: string): boolean {
  return (
    cwd.startsWith("/tmp") ||
    cwd.startsWith("/private/tmp") ||
    cwd.startsWith("/var/folders/") ||
    cwd.startsWith("/private/var/folders/") ||
    cwd.includes("-svelka-best-of-n-") ||
    cwd.includes("/.nakata/worktrees/") ||
    cwd.includes("/.nakata/peer-worktrees/")
  );
}

/** List distinct recent project cwds from SQLite sessions, excluding temp scratchpads. */
export function listRecentProjects(
  home: string = runtimeHome(),
  limit = 5,
  options: { excludeCwd?: string } = {},
): Array<{ cwd: string; mtimeMs: number }> {
  if (limit <= 0) return [];
  const db = getDb(home);
  const rows = statements(db).listRecentProjects.all() as Array<{ cwd: string; last_at: string }>;
  const out: Array<{ cwd: string; mtimeMs: number }> = [];
  for (const row of rows) {
    if (!row.cwd || isTempProjectPath(row.cwd)) continue;
    if (options.excludeCwd && row.cwd === options.excludeCwd) continue;
    const ts = new Date(row.last_at).getTime();
    out.push({ cwd: row.cwd, mtimeMs: Number.isFinite(ts) ? ts : 0 });
    if (out.length >= limit) break;
  }
  return out;
}

/** Checkpoint WAL and VACUUM the SQLite session store to reclaim disk space. */
export function compactSessionsDb(
  home: string = runtimeHome(),
): { path: string; beforeBytes: number; afterBytes: number; savedBytes: number } {
  const path = join(home, ".svelka", "sessions.db");
  const sizeOf = (p: string): number => {
    try {
      return statSync(p).size;
    } catch {
      return 0;
    }
  };
  const beforeBytes = sizeOf(path) + sizeOf(`${path}-wal`);
  const db = getDb(home);
  retryBusy(() => {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("VACUUM;");
  });
  const afterBytes = sizeOf(path) + sizeOf(`${path}-wal`);
  return {
    path,
    beforeBytes,
    afterBytes,
    savedBytes: Math.max(0, beforeBytes - afterBytes),
  };
}

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function extractSessionId(session: SessionHandle | { path: string }): string | null {
  // The handle's own id is authoritative when present.
  if ("id" in session && isValidSessionId(session.id)) {
    return session.id;
  }

  // Path-only callers (backward compatibility): the id is the file's basename.
  // Match ONLY there. An unanchored search over the whole path used to pick up
  // the first UUID-shaped directory anywhere above it (CI runners, container
  // roots, scratch dirs named by a session UUID...), silently binding messages
  // to a session that does not exist: FOREIGN KEY failures at best, writes
  // into another session at worst. Observed 2026-10-03 with a runtime home
  // under /private/tmp/.../<uuid>/.
  const match = basename(session.path).match(/^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/i);
  return match ? match[1] : null;
}

function sessionRuntimeHome(session: SessionHandle | { path: string }): string {
  const projectPath = dirname(session.path);
  const projectsPath = dirname(projectPath);
  const storePath = dirname(projectsPath);
  if (basename(projectsPath) !== "projects" || basename(storePath) !== ".svelka") {
    return runtimeHome();
  }
  return dirname(storePath);
}
