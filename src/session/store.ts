// Svelka session store - configurable backend.
//
// Default: JSONL (original implementation).
// Set SVELKA_SESSION_STORE=sqlite to use SQLite backend.
//
// All imports in the codebase use this file. It delegates to the chosen backend.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import type { ConversationMessage } from "../types/core.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import {
  expectedSessionRewriteFingerprint,
  sessionTranscriptFingerprint,
} from "./rewrite-guard.ts";
import type {
  ListSessionsOptions,
  PersistedMessage,
  SessionHandle,
  SessionListEntry,
} from "./types.ts";

// Re-export path helpers (shared by both backends)
export { decodeCwd, encodeCwd, isValidSessionId, projectDir, readFirstUserLine, type RecentProject, resolveSessionPath } from "./jsonl-store.ts";
export { compactSessionsDb } from "./sqlite-store.ts";

// ---------------------------------------------------------------------------
// Backend selection
// ---------------------------------------------------------------------------

const useSqlite = process.env.SVELKA_SESSION_STORE === "sqlite";
type SessionRef = SessionHandle | { path: string };

/** Backend module for the configured store: SQLite when opted in, else JSONL. */
function backend(): typeof import("./jsonl-store.ts") {
	return require(useSqlite ? "./sqlite-store.ts" : "./jsonl-store.ts");
}

export function listRecentProjects(
  home?: string,
  limit?: number,
  options?: { excludeCwd?: string },
) {
  return backend().listRecentProjects(home, limit, options);
}

function sessionWriteLockPath(path: string): string {
  const canonical = resolve(path);
  const projectPath = dirname(canonical);
  const projectsPath = dirname(projectPath);
  const storePath = dirname(projectsPath);
  const root = basename(projectsPath) === "projects" && basename(storePath) === ".svelka"
    ? join(storePath, "session-locks")
    : join(projectPath, ".session-locks");
  const id = createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return join(root, `${id}.lock`);
}

function withSessionWriteLock<T>(session: SessionRef, callback: () => T): T {
  return withDirLock(sessionWriteLockPath(session.path), callback);
}

function sessionCoordinates(session: SessionRef): { id: string; cwd: string; home: string } | undefined {
  const canonical = resolve(session.path);
  const projectPath = dirname(canonical);
  const projectsPath = dirname(projectPath);
  const storePath = dirname(projectsPath);
  if (basename(projectsPath) !== "projects" || basename(storePath) !== ".svelka") return undefined;

  const jsonl = require("./jsonl-store.ts");
  const fileId = basename(canonical).replace(/\.(?:jsonl|sqlite)$/i, "");
  const id = "id" in session && typeof session.id === "string" ? session.id : fileId;
  if (!jsonl.isValidSessionId(id)) return undefined;
  let cwd: string;
  try {
    cwd = jsonl.decodeCwd(basename(projectPath));
  } catch {
    return undefined;
  }
  return { id, cwd, home: dirname(storePath) };
}

function sessionRefFor(id: string, cwd: string, home: string): SessionHandle {
  const jsonl = require("./jsonl-store.ts");
  const path = useSqlite
    ? join(jsonl.projectDir(cwd, home), `${id}.sqlite`)
    : jsonl.resolveSessionPath(cwd, id, home);
  return { id, path };
}

function assertCompactionBaseCurrent(session: SessionRef, messages: ConversationMessage[]): void {
  const expected = expectedSessionRewriteFingerprint(messages);
  if (!expected) return;
  const coordinates = sessionCoordinates(session);
  if (!coordinates) throw new Error("session compaction rewrite cannot verify durable identity");
  const current = backend().readSession(
    coordinates.id,
    coordinates.cwd,
    coordinates.home,
  ) as PersistedMessage[];
  if (sessionTranscriptFingerprint(current) !== expected) {
    throw new Error("session changed during compaction; refusing stale rewrite");
  }
}

// ---------------------------------------------------------------------------
// Core API (delegates to chosen backend)
// ---------------------------------------------------------------------------

export function createSession(
  cwd: string,
  home: string = runtimeHome(),
): SessionHandle {
  if (useSqlite) {
    // Delegate to the SQLite backend (sync). The previous inline version
    // never INSERTed into the sessions table and returned a .jsonl path, so
    // the first appendMessage hit a FOREIGN KEY violation. createSession in
    // sqlite-store does the INSERT and returns the correct .sqlite handle.
    const mod = require("./sqlite-store.ts");
    return mod.createSession(cwd, home);
  }
  // JSONL (synchronous, no await needed)
  const mod = require("./jsonl-store.ts");
  return mod.createSession(cwd, home);
}

export function appendMessage(
  session: SessionRef,
  msg: ConversationMessage,
  metadata?: Record<string, unknown>,
): void {
  return withSessionWriteLock(session, () => {
    return backend().appendMessage(session, msg, metadata);
  });
}

export function rewriteSession(
  session: SessionRef,
  messages: ConversationMessage[],
): void {
  return withSessionWriteLock(session, () => {
    // Anchored compaction runs the expensive provider call outside this lock.
    // If another process appended to the same resumed session meanwhile, never
    // rename/delete that newer transcript with a stale compacted snapshot.
    assertCompactionBaseCurrent(session, messages);
    return backend().rewriteSession(session, messages);
  });
}

export function repairSession(
  id: string,
  cwd: string,
  home: string = runtimeHome(),
): { removed: number } {
  const jsonl = require("./jsonl-store.ts");
  if (!jsonl.isValidSessionId(id)) return { removed: 0 };
  const session = sessionRefFor(id, cwd, home);
  return withSessionWriteLock(session, () => {
    if (useSqlite) {
      const mod = require("./sqlite-store.ts");
      // Reading through the normal backend first both scopes the UUID to `cwd`
      // and runs any legacy SQLite schema migrations before the repair writer opens
      // the database. The repair helper then preserves original timestamps/metadata
      // instead of using rewriteSession's compaction-oriented restamping semantics.
      const before = mod.readSession(id, cwd, home) as PersistedMessage[];
      const repair = require("./sqlite-repair.ts");
      return repair.repairSqliteSession(id, cwd, home, before);
    }
    const mod = require("./jsonl-store.ts");
    return mod.repairSession(id, cwd, home);
  });
}

export function readSession(
  id: string,
  cwd: string,
  home: string = runtimeHome(),
  maxTail?: number,
): PersistedMessage[] {
  return backend().readSession(id, cwd, home, maxTail);
}

export async function readSessionAsync(
  id: string,
  cwd: string,
  home: string = runtimeHome(),
  maxTail?: number,
): Promise<PersistedMessage[]> {
  if (useSqlite) return backend().readSession(id, cwd, home, maxTail);
  return backend().readSessionAsync(id, cwd, home, maxTail);
}

export interface SessionWindow {
	messages: PersistedMessage[];
	truncated: boolean;
}

/** A bounded chronological slice that can be expanded toward older messages. */
export interface SessionHistoryPage {
	messages: PersistedMessage[];
	hasOlder: boolean;
	/** Zero-based index of the first returned message in the full transcript. */
	startIndex: number;
}

function finishSessionWindow(
	messages: PersistedMessage[],
	limit: number,
): SessionWindow {
	const truncated = messages.length > limit;
	return {
		messages: limit === 0 ? [] : truncated ? messages.slice(-limit) : messages,
		truncated,
	};
}

/** Read a bounded tail plus one sentinel row so truncation is exact. */
export function readSessionWindow(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
	maxMessages: number,
): SessionWindow {
	if (!Number.isFinite(maxMessages)) {
		return { messages: readSession(id, cwd, home), truncated: false };
	}
	const limit = Math.max(0, Math.floor(maxMessages));
	return finishSessionWindow(readSession(id, cwd, home, limit + 1), limit);
}

/** Async bounded tail with the same exact truncation signal. */
export async function readSessionWindowAsync(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
	maxMessages: number,
): Promise<SessionWindow> {
	if (!Number.isFinite(maxMessages)) {
		return { messages: await readSessionAsync(id, cwd, home), truncated: false };
	}
	const limit = Math.max(0, Math.floor(maxMessages));
	return finishSessionWindow(
		await readSessionAsync(id, cwd, home, limit + 1),
		limit,
	);
}

/**
 * Read one chronological page ending immediately before `beforeIndex`.
 * The first call uses `beforeIndex = Infinity` and therefore returns the newest
 * tail. Subsequent calls pass the prior page's startIndex to explicitly expand
 * toward older persisted messages without duplicating the existing page.
 */
export function readSessionHistoryPage(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
	pageSize: number,
	beforeIndex: number = Number.POSITIVE_INFINITY,
): SessionHistoryPage {
	if (!useSqlite) {
		const mod = require("./jsonl-store.ts") as typeof import("./jsonl-store.ts");
		return mod.readSessionHistoryPage(id, cwd, home, pageSize, beforeIndex);
	}
	const all = readSession(id, cwd, home);
	const size = Math.max(0, Math.floor(pageSize));
	const end = Number.isFinite(beforeIndex)
		? Math.min(all.length, Math.max(0, Math.floor(beforeIndex)))
		: all.length;
	const start = Math.max(0, end - size);
	return {
		messages: all.slice(start, end),
		hasOlder: start > 0,
		startIndex: start,
	};
}

export function getSessionEntry(
  id: string,
  cwd: string,
  home: string = runtimeHome(),
  options: { includeArchived?: boolean; includeFirstUserLine?: boolean } = {},
): SessionListEntry | undefined {
  if (!useSqlite) {
    const mod = require("./jsonl-store.ts") as typeof import("./jsonl-store.ts");
    return mod.getSessionEntry(id, cwd, home, options);
  }
  return listSessions(cwd, home, {
    includeArchived: options.includeArchived,
    includeFirstUserLine: options.includeFirstUserLine,
  }).find((entry) => entry.id === id);
}

export function listSessions(
  cwd: string,
  home: string = runtimeHome(),
  options: ListSessionsOptions = {},
): SessionListEntry[] {
  return backend().listSessions(cwd, home, options);
}

export function deleteSession(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
): boolean {
  const jsonl = require("./jsonl-store.ts");
  if (!jsonl.isValidSessionId(id)) return false;
  const session = sessionRefFor(id, cwd, home);
  return withSessionWriteLock(session, () => {
    if (useSqlite) {
      const mod = require("./sqlite-store.ts");
      return mod.deleteSession(id, cwd, home);
    }
    // A created session exists even before its first message: creation
    // writes the .meta.json sidecar (seq assignment) while the .jsonl
    // transcript stays lazy. Check both so a message-less session still
    // reports existed=true on its first delete.
    const sessionPath = jsonl.resolveSessionPath(cwd, id, home);
    const existed = existsSync(sessionPath) || existsSync(sessionPath.replace(/\.jsonl$/, ".meta.json"));
    jsonl.deleteSession(id, cwd, home);
    return existed;
  });
}

export function setSessionClosedAt(
  id: string,
  cwd: string,
  closedAt: number | undefined,
  home: string = runtimeHome(),
): boolean {
  return backend().setSessionClosedAt(id, cwd, closedAt, home);
}

export function setSessionArchived(
  id: string,
  cwd: string,
  archived: boolean,
  home: string = runtimeHome(),
): boolean {
  return backend().setSessionArchived(id, cwd, archived, home);
}

/** Create a new session containing messages through a selected timeline index. */
export function forkSessionAt(
	id: string,
	messageIndex: number,
	cwd: string,
	home: string = runtimeHome(),
): SessionHandle {
	return backend().forkSessionAt(id, messageIndex, cwd, home);
}

/** Clone an entire session (full transcript + optional title suffix) into a new independent session. */
export function forkSession(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
): SessionHandle {
	const prior = readSession(id, cwd, home);
	const handle =
		prior.length > 0
			? forkSessionAt(id, prior.length - 1, cwd, home)
			: createSession(cwd, home);
	try {
		const { loadSessionMeta, setSessionTitle } = require("./meta.ts") as typeof import("./meta.ts");
		const srcTitle = loadSessionMeta(cwd, id, home).title;
		if (srcTitle) {
			const cleanBase = srcTitle.replace(/\s*\(fork\)\s*$/i, "").trim();
			setSessionTitle(cwd, handle.id, `${cleanBase} (fork)`, home);
		}
	} catch {
		/* best-effort title carry-over */
	}
	return handle;
}
