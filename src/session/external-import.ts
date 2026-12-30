import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { appendMessage, createSession, deleteSession, listSessions, projectDir, readSession } from "./store.ts";
import { observeCorrectionPrompt } from "../corrections/observer.ts";
import type { ConversationMessage } from "../types/core.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { externalTranscriptPathSafe } from "./external-path-safety.ts";

export type ExternalSource = "claude" | "codex" | "hermes";

export interface ExternalMessage {
  role: "user" | "assistant";
  content: string;
  timestamp?: string;
}

export interface ExternalSession {
  source: ExternalSource;
  id: string;
  path: string;
  mtimeMs: number;
  messages: ExternalMessage[];
}

const SOURCE_DIRS: Record<ExternalSource, string[]> = {
  claude: [".claude", "projects"],
  codex: [".codex", "sessions"],
  hermes: [".hermes", "sessions"],
};

const MAX_EXTERNAL_FILES = 1_024;
const MAX_EXTERNAL_ENTRIES = 8_192;
const MAX_EXTERNAL_DEPTH = 12;
const MAX_EXTERNAL_FILE_BYTES = 32 * 1024 * 1024;
const MAX_EXTERNAL_TOTAL_BYTES = 128 * 1024 * 1024;

function sourceRoot(source: ExternalSource, home: string): string {
  return join(home, ...SOURCE_DIRS[source]);
}

function cleanText(value: string): string {
  return value
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, "")
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, "")
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, "")
    .trim();
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("");
}

/**
 * Reject a redirected foreign-session namespace before traversal. Dirent checks
 * protect descendants, but readdirSync(root) itself follows a symlinked root or
 * parent such as ~/.codex -> /outside. Walk the lexical source-root chain through
 * the caller-selected home itself and fail closed on any symlink in that namespace.
 */
function sourceRootSafe(root: string, home: string): boolean {
  const boundary = resolve(home);
  let current = resolve(root);
  while (true) {
    try {
      if (lstatSync(current).isSymbolicLink()) return false;
    } catch {
      return false;
    }
    if (current === boundary) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Bounded foreign-session discovery. Dirent metadata avoids following symlinked
 * directories (including cycles), and the entry/file/depth caps keep a corrupted
 * or unexpectedly huge foreign cache from blocking the TUI indefinitely.
 */
function collectFiles(root: string, home: string): string[] {
  if (!existsSync(root) || !sourceRootSafe(root, home)) return [];
  const result: string[] = [];
  const pending: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
  let inspected = 0;

  while (pending.length > 0 && result.length < MAX_EXTERNAL_FILES && inspected < MAX_EXTERNAL_ENTRIES) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(current.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (inspected++ >= MAX_EXTERNAL_ENTRIES || result.length >= MAX_EXTERNAL_FILES) break;
      if (entry.isSymbolicLink()) continue;
      const path = join(current.path, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < MAX_EXTERNAL_DEPTH) pending.push({ path, depth: current.depth + 1 });
        continue;
      }
      if (entry.isFile() && /\.(jsonl|json)$/.test(entry.name)) result.push(path);
    }
  }
  return result;
}

interface BoundedExternalRead {
  text: string | null;
  bytesRead: number;
}

/**
 * Read one foreign transcript through an open fd, never through an unbounded
 * readFileSync after a stale stat. Revalidate the full lexical namespace after
 * open: discovery-time dirent checks are not enough because a descendant parent
 * can be replaced by a symlink between traversal and open(). The opened descriptor
 * must then still identify the same lexical non-symlink file. Allocate only the
 * opened file's bounded size and discard snapshots whose fd changes size while
 * being read.
 */
function readExternalTextBounded(path: string, root: string, home: string, remainingBudget: number): BoundedExternalRead {
  const cap = Math.max(0, Math.min(MAX_EXTERNAL_FILE_BYTES, Math.floor(remainingBudget)));
  if (cap === 0) return { text: null, bytesRead: 0 };
  const fd = openSync(path, "r");
  try {
    // This check intentionally happens after open(). If discovery saw ordinary
    // directories but a parent was swapped to a symlink before open, the current
    // lexical chain exposes that redirect before any transcript bytes are read.
    if (!sourceRootSafe(root, home) || !externalTranscriptPathSafe(home, root, path)) {
      return { text: null, bytesRead: 0 };
    }
    const before = fstatSync(fd);
    let lexical;
    try {
      lexical = lstatSync(path);
    } catch {
      return { text: null, bytesRead: 0 };
    }
    if (!before.isFile() || !lexical.isFile() || before.dev !== lexical.dev || before.ino !== lexical.ino || before.size > cap) {
      return { text: null, bytesRead: 0 };
    }

    const size = Math.max(0, Math.floor(before.size));
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, buffer, offset, size - offset, null);
      if (count === 0) break;
      offset += count;
    }

    const after = fstatSync(fd);
    if (!after.isFile() || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) {
      return { text: null, bytesRead: offset };
    }
    return { text: buffer.subarray(0, offset).toString("utf8"), bytesRead: offset };
  } finally {
    closeSync(fd);
  }
}

function parseClaude(raw: string): ExternalMessage[] {
  const result: ExternalMessage[] = [];
  for (const line of raw.split("\n")) {
    try {
      const row = JSON.parse(line) as {
        type?: string;
        timestamp?: string;
        message?: { role?: string; content?: unknown };
      };
      if (
        (row.type !== "user" && row.type !== "assistant") ||
        (row.message?.role !== "user" && row.message?.role !== "assistant")
      ) continue;
      const content = cleanText(textContent(row.message.content));
      if (content.trim()) result.push({ role: row.message.role, content, timestamp: row.timestamp });
    } catch {
      // A partially written event must not hide the readable remainder.
    }
  }
  return result;
}

function parseCodex(raw: string): ExternalMessage[] {
  const result: ExternalMessage[] = [];
  for (const line of raw.split("\n")) {
    try {
      const row = JSON.parse(line) as {
        timestamp?: string;
        type?: string;
        payload?: { type?: string; role?: string; content?: unknown };
      };
      const payload = row.payload;
      if (
        row.type !== "response_item" ||
        payload?.type !== "message" ||
        (payload.role !== "user" && payload.role !== "assistant")
      ) continue;
      const content = cleanText(textContent(payload.content));
      if (content.trim()) result.push({ role: payload.role, content, timestamp: row.timestamp });
    } catch {
      // A partially written event must not hide the rest of a readable transcript.
    }
  }
  return result;
}

function parseHermes(raw: string): ExternalMessage[] {
  try {
    const root = JSON.parse(raw) as {
      request?: { body?: { messages?: Array<{ role?: string; content?: unknown }> } };
    };
    return (root.request?.body?.messages ?? [])
      .filter((message) => message.role === "user" || message.role === "assistant")
      .map((message) => ({
        role: message.role as "user" | "assistant",
        content: cleanText(textContent(message.content)),
      }))
      .filter((message) => message.content.trim());
  } catch {
    return [];
  }
}

function parse(source: ExternalSource, raw: string): ExternalMessage[] {
  return source === "claude" ? parseClaude(raw) : source === "codex" ? parseCodex(raw) : parseHermes(raw);
}

export function listExternalSessions(source: ExternalSource, home: string = homedir()): ExternalSession[] {
  const root = sourceRoot(source, home);
  const files = collectFiles(root, home).flatMap((path) => {
    try {
      const stats = statSync(path);
      return stats.isFile() ? [{ path, mtimeMs: stats.mtimeMs }] : [];
    } catch {
      return [];
    }
  }).sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions: ExternalSession[] = [];
  let parsedBytes = 0;
  for (const file of files) {
    // Parse newest sessions first and enforce one total I/O/memory budget for the
    // discovery call. The fd reader re-checks namespace, size and lexical identity
    // around the bounded read, so a changed/redirected transcript cannot escape caps.
    const remaining = MAX_EXTERNAL_TOTAL_BYTES - parsedBytes;
    if (remaining <= 0) break;
    let snapshot: BoundedExternalRead;
    try {
      snapshot = readExternalTextBounded(file.path, root, home, remaining);
    } catch {
      continue;
    }
    parsedBytes += snapshot.bytesRead;
    if (snapshot.text === null) continue;

    let messages: ExternalMessage[];
    try {
      messages = parse(source, snapshot.text);
    } catch {
      continue;
    }
    if (!messages.length) continue;
    const id = basename(file.path).replace(/\.(jsonl|json)$/, "");
    sessions.push({ source, id, path: file.path, mtimeMs: file.mtimeMs, messages });
  }
  return sessions;
}

const EXTERNAL_IMPORTS_INDEX_FILE = ".external-imports.json";

interface ExternalImportsIndex {
  version: 1;
  imports: Record<string, string>;
  scannedIds: string[];
}

function importIndexKey(source: ExternalSource, externalId: string): string {
  return `${source}\0${externalId}`;
}

function readExternalImportsIndex(dir: string): ExternalImportsIndex {
  const indexPath = join(dir, EXTERNAL_IMPORTS_INDEX_FILE);
  const st = lstatSync(indexPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return { version: 1, imports: {}, scannedIds: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(indexPath, "utf8")) as Partial<ExternalImportsIndex>;
    if (parsed?.version !== 1 || typeof parsed.imports !== "object" || parsed.imports === null || !Array.isArray(parsed.scannedIds)) {
      return { version: 1, imports: {}, scannedIds: [] };
    }
    const imports: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.imports)) {
      if (typeof v === "string") imports[k] = v;
    }
    const scannedIds = parsed.scannedIds.filter((id): id is string => typeof id === "string");
    return { version: 1, imports, scannedIds };
  } catch {
    return { version: 1, imports: {}, scannedIds: [] };
  }
}

function writeExternalImportsIndex(dir: string, index: ExternalImportsIndex): void {
  try {
    atomicWriteFile(join(dir, EXTERNAL_IMPORTS_INDEX_FILE), JSON.stringify(index));
  } catch {
    // Best-effort sidecar: legacy scan remains authoritative fallback.
  }
}

function sessionMayContainImport(dir: string, sessionId: string): boolean {
  const jsonlPath = join(dir, `${sessionId}.jsonl`);
  const st = lstatSync(jsonlPath, { throwIfNoEntry: false });
  if (!st) return true; // Non-JSONL backend (e.g. SQLite): fall back to readSession().
  if (st.isSymbolicLink() || !st.isFile()) return false;
  try {
    return readFileSync(jsonlPath).includes("importedFrom");
  } catch {
    return true;
  }
}

function alreadyImported(source: ExternalSource, externalId: string, cwd: string): boolean {
  // Archived local sessions still prove this foreign transcript was imported.
  // Ignoring them lets archive→resume re-import the same external session and
  // creates duplicate local history/provenance records.
  const dir = projectDir(cwd);
  const index = readExternalImportsIndex(dir);
  const targetKey = importIndexKey(source, externalId);

  // O(1) fast path: check the recorded local session directly before scanning
  // the full project session directory. Archived sessions remain readable via
  // readSession(), while deleted sessions return [] and fall through to prune.
  const recordedLocalId = index.imports[targetKey];
  if (recordedLocalId) {
    try {
      const confirmed = readSession(recordedLocalId, cwd).some(
        (message) => message.metadata?.importedFrom === source && message.metadata.externalSessionId === externalId,
      );
      if (confirmed) return true;
    } catch {
      // Fall through to full check and prune stale index entries.
    }
  }

  const sessions = listSessions(cwd, undefined, {
    includeArchived: true,
    includeFirstUserLine: false,
  });
  if (sessions.length === 0) return false;

  const liveIds = new Set(sessions.map((entry) => entry.id));
  const scannedSet = new Set(index.scannedIds);
  let indexDirty = false;

  // Prune deleted sessions so delete -> re-import remains allowed.
  for (const [key, localId] of Object.entries(index.imports)) {
    if (!liveIds.has(localId)) {
      delete index.imports[key];
      indexDirty = true;
    }
  }
  for (const id of scannedSet) {
    if (!liveIds.has(id)) {
      scannedSet.delete(id);
      indexDirty = true;
    }
  }

  if (recordedLocalId && (!liveIds.has(recordedLocalId) || index.imports[targetKey] === recordedLocalId)) {
    delete index.imports[targetKey];
    scannedSet.delete(recordedLocalId);
    indexDirty = true;
  }

  // Scan only legacy/unindexed sessions once; skip JSONL transcripts lacking "importedFrom".
  let matched = false;
  for (const entry of sessions) {
    if (scannedSet.has(entry.id)) continue;
    indexDirty = true;
    if (sessionMayContainImport(dir, entry.id)) {
      try {
        for (const message of readSession(entry.id, cwd)) {
          const msgSource = message.metadata?.importedFrom;
          const msgExtId = message.metadata?.externalSessionId;
          if (
            (msgSource === "claude" || msgSource === "codex" || msgSource === "hermes") &&
            typeof msgExtId === "string" &&
            msgExtId.length > 0
          ) {
            const foundKey = importIndexKey(msgSource, msgExtId);
            index.imports[foundKey] = entry.id;
            if (foundKey === targetKey) matched = true;
          }
        }
      } catch {
        // Ignore unreadable legacy session.
      }
    }
    scannedSet.add(entry.id);
  }

  if (indexDirty) {
    index.scannedIds = [...scannedSet];
    writeExternalImportsIndex(dir, index);
  }
  return matched || Boolean(index.imports[targetKey] && liveIds.has(index.imports[targetKey]));
}

function recordExternalImportIndex(source: ExternalSource, externalId: string, localId: string, cwd: string): void {
  const dir = projectDir(cwd);
  const index = readExternalImportsIndex(dir);
  index.imports[importIndexKey(source, externalId)] = localId;
  if (!index.scannedIds.includes(localId)) {
    index.scannedIds.push(localId);
  }
  writeExternalImportsIndex(dir, index);
}

function selectExternalSession(sessions: ExternalSession[], source: ExternalSource, selector?: string): ExternalSession {
  if (!selector) {
    const latest = sessions[0];
    if (!latest) throw new Error(`No readable ${source} session found.`);
    return latest;
  }
  const exact = sessions.filter((session) => session.id === selector);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new Error(`Ambiguous ${source} session id '${selector}'.`);
  const prefix = sessions.filter((session) => session.id.startsWith(selector));
  if (prefix.length === 1) return prefix[0]!;
  if (prefix.length > 1) throw new Error(`Ambiguous ${source} session selector '${selector}'.`);
  throw new Error(`No readable ${source} session found matching ${selector}.`);
}

export function importExternalSession(
  source: ExternalSource,
  cwd: string,
  selector?: string,
  home: string = homedir(),
): { handle: { id: string; path: string }; session: ExternalSession; alreadyImported: boolean } {
  const sessions = listExternalSessions(source, home);
  const selected = selectExternalSession(sessions, source, selector);
  // Duplicate detection and local session creation must be one cross-process
  // critical section. Two terminal tabs can otherwise both observe "not yet
  // imported" and create duplicate local transcripts before either writes the
  // provenance row the other scan is looking for.
  return withDirLock(join(projectDir(cwd), ".external-import.lock"), () => {
    if (alreadyImported(source, selected.id, cwd)) {
      throw new Error(`${source} session ${selected.id} was already imported.`);
    }
    const handle = createSession(cwd);
    try {
      for (const message of selected.messages) {
        const imported: ConversationMessage = { type: message.role, content: message.content };
        appendMessage(handle, imported, {
          importedFrom: source,
          externalSessionId: selected.id,
          ...(message.timestamp ? { externalTimestamp: message.timestamp } : {}),
        });
      }
    } catch (error) {
      // A failed append must not leave a partial transcript carrying import
      // provenance: that would make the next retry look "already imported" while
      // silently missing the remainder of the foreign session.
      try { deleteSession(handle.id, cwd); } catch { /* preserve the original append failure */ }
      throw error;
    }
    recordExternalImportIndex(source, selected.id, handle.id, cwd);
    return { handle, session: selected, alreadyImported: false };
  });
}

export function learnExternalTaste(
  source: ExternalSource,
  cwd: string,
  home: string = homedir(),
  storeHome?: string,
): { sessions: number; messages: number; evidence: number; promoted: number } {
  const summary = { sessions: 0, messages: 0, evidence: 0, promoted: 0 };
  for (const session of listExternalSessions(source, home)) {
    summary.sessions += 1;
    for (const message of session.messages) {
      if (message.role !== "user" || !message.content.trim()) continue;
      summary.messages += 1;
      const notice = observeCorrectionPrompt({
        ...(storeHome ? { home: storeHome } : {}),
        text: message.content,
        cwd,
        sessionId: `${source}:${session.id}`,
      });
      if (notice) {
        summary.evidence += 1;
        if (notice.kind === "learned") summary.promoted += 1;
      }
    }
  }
  return summary;
}

export function sourceFromArg(value: string): ExternalSource | undefined {
  const source = value.replace(/^@/, "").toLowerCase();
  return source === "claude" || source === "codex" || source === "hermes" ? source : undefined;
}
