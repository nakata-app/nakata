import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import type { EnterpriseAuditEvent, EnterpriseIntegrationConfig } from "./enterprise-integrations.ts";

const MAX_QUEUE_EVENTS = 10_000;
const MAX_QUEUE_BYTES = 64 * 1024 * 1024;
const MAX_ERROR_CHARS = 512;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const LEASE_DURATION_MS = 30_000;
const READ_CHUNK_BYTES = 64 * 1024;
const ANSI_ESCAPE_RE =
  /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[PX^_][^\u001b]*\u001b\\|[@-Z\\-_])|\u009b[0-?]*[ -/]*[@-~]/g;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export interface EnterpriseSiemQueueEntry {
  eventId: string;
  event: EnterpriseAuditEvent;
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
  leaseId?: string;
  leaseUntil?: number;
  lastError?: string;
}
interface QueueState { version: 1; events: EnterpriseSiemQueueEntry[] }
export interface EnterpriseSiemQueueStatus {
  pending: number;
  oldestCreatedAt?: string;
  nextRetryAt?: string;
  leased: number;
}

function safeLeaseEqual(expected: string | undefined, provided: string): boolean {
  if (typeof expected !== "string" || expected.length === 0 || typeof provided !== "string" || provided.length === 0) {
    return false;
  }
  const digestA = createHash("sha256").update(expected, "utf8").digest();
  const digestB = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

function sanitizeErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_AND_BIDI_RE, "").slice(0, MAX_ERROR_CHARS);
}

function assertValidEpochMs(value: number, maxAllowed = MAX_EPOCH_MS): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maxAllowed) {
    throw new Error("SIEM outbox timestamp must be a finite epoch millisecond value.");
  }
}

function isValidQueueEntry(entry: unknown): entry is EnterpriseSiemQueueEntry {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const candidate = entry as Record<string, unknown>;
  if (typeof candidate.eventId !== "string" || candidate.eventId.length === 0 || candidate.eventId.length > 256) {
    return false;
  }
  if (!candidate.event || typeof candidate.event !== "object" || Array.isArray(candidate.event)) {
    return false;
  }
  if (!Number.isSafeInteger(candidate.attempts) || (candidate.attempts as number) < 0) {
    return false;
  }
  if (
    typeof candidate.nextAttemptAt !== "number" ||
    !Number.isFinite(candidate.nextAttemptAt) ||
    candidate.nextAttemptAt < 0 ||
    candidate.nextAttemptAt > MAX_EPOCH_MS
  ) {
    return false;
  }
  if (typeof candidate.createdAt !== "string" || candidate.createdAt.length === 0 || !Number.isFinite(Date.parse(candidate.createdAt))) {
    return false;
  }
  if (candidate.leaseUntil !== undefined) {
    if (
      typeof candidate.leaseUntil !== "number" ||
      !Number.isFinite(candidate.leaseUntil) ||
      candidate.leaseUntil < 0 ||
      candidate.leaseUntil > MAX_EPOCH_MS
    ) {
      return false;
    }
  }
  if (candidate.leaseId !== undefined) {
    if (typeof candidate.leaseId !== "string" || candidate.leaseId.length === 0 || candidate.leaseId.length > 256) {
      return false;
    }
  }
  if (candidate.lastError !== undefined) {
    if (typeof candidate.lastError !== "string" || candidate.lastError.length > MAX_ERROR_CHARS) {
      return false;
    }
  }
  return true;
}

function pathFor(config: EnterpriseIntegrationConfig): string {
  const configured = config.siem?.queueFile;
  const path = configured ?? join(homedir(), ".nakata", "enterprise", "siem-outbox.json");
  if (path.includes("\0")) throw new Error("SIEM outbox path must not contain NUL bytes.");
  if (!isAbsolute(path)) throw new Error("SIEM outbox path must be absolute.");
  return resolve(path);
}
function safeDirectory(path: string): void {
  assertNoSymlinkAncestors(path, "SIEM outbox");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  assertNoSymlinkAncestors(path, "SIEM outbox");
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("SIEM outbox directory must be a real directory, not a symlink.");
  if ((stat.mode & 0o077) !== 0) throw new Error("SIEM outbox directory permissions must be 0700.");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid() && stat.uid !== 0) {
    throw new Error("SIEM outbox directory must be owned by the service account or root.");
  }
}
function emptyState(): QueueState { return { version: 1, events: [] }; }
function readState(path: string): QueueState {
  safeDirectory(dirname(path));
  assertNoSymlinkAncestors(path, "SIEM outbox");
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) return emptyState();
  if (existing.isSymbolicLink()) {
    throw new Error("SIEM outbox must not be a symlink.");
  }
  if (!existing.isFile()) {
    throw new Error("SIEM outbox must be a private regular file no larger than 64 MiB.");
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_QUEUE_BYTES || (stat.mode & 0o077) !== 0) {
      throw new Error("SIEM outbox must be a private regular file no larger than 64 MiB.");
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid() && stat.uid !== 0) {
      throw new Error("SIEM outbox file must be owned by the service account or root.");
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const toRead = Math.min(scratch.length, MAX_QUEUE_BYTES + 1 - total);
      const bytesRead = readSync(fd, scratch, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_QUEUE_BYTES) {
        throw new Error("SIEM outbox must be a private regular file no larger than 64 MiB.");
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("SIEM outbox schema or capacity is invalid.");
    }
    const parsed = value as Partial<QueueState>;
    if (parsed.version !== 1 || !Array.isArray(parsed.events) || parsed.events.length > MAX_QUEUE_EVENTS) {
      throw new Error("SIEM outbox schema or capacity is invalid.");
    }
    for (const entry of parsed.events) {
      if (!isValidQueueEntry(entry)) throw new Error("SIEM outbox contains an invalid event record.");
    }
    return parsed as QueueState;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SIEM outbox")) throw error;
    throw new Error("SIEM outbox is corrupt, unreadable, or a symlink.");
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}
function writeState(path: string, state: QueueState): void {
  safeDirectory(dirname(path));
  assertNoSymlinkAncestors(path, "SIEM outbox");
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("Refusing to replace an unsafe SIEM outbox path.");
  }
  atomicWriteFile(path, JSON.stringify(state, null, 2) + "\n");
}
function transact<T>(config: EnterpriseIntegrationConfig, callback: (state: QueueState) => T): T {
  const path = pathFor(config);
  assertNoSymlinkAncestors(path, "SIEM outbox");
  safeDirectory(dirname(path));
  return withDirLock(path + ".lock", () => {
    const state = readState(path);
    const result = callback(state);
    writeState(path, state);
    return result;
  }, 5_000);
}
function snapshot(config: EnterpriseIntegrationConfig): QueueState {
  return readState(pathFor(config));
}

export function enqueueEnterpriseSiemEvent(config: EnterpriseIntegrationConfig, event: EnterpriseAuditEvent): string {
  const eventId = randomUUID();
  transact(config, state => {
    if (state.events.length >= MAX_QUEUE_EVENTS) {
      throw new Error("Durable SIEM outbox is full (10000 pending events); new audit events are blocked.");
    }
    state.events.push({
      eventId,
      event,
      createdAt: new Date().toISOString(),
      attempts: 0,
      nextAttemptAt: Date.now(),
    });
  });
  return eventId;
}

export function claimEnterpriseSiemEvent(
  config: EnterpriseIntegrationConfig,
  eventId?: string,
  now = Date.now(),
): EnterpriseSiemQueueEntry | null {
  assertValidEpochMs(now, MAX_EPOCH_MS - LEASE_DURATION_MS);
  return transact(config, state => {
    const entry = state.events.find(candidate =>
      (eventId === undefined || candidate.eventId === eventId) &&
      candidate.nextAttemptAt <= now &&
      (!candidate.leaseUntil || candidate.leaseUntil <= now));
    if (!entry) return null;
    entry.leaseId = randomUUID();
    entry.leaseUntil = now + LEASE_DURATION_MS;
    return structuredClone(entry);
  });
}

export function acknowledgeEnterpriseSiemEvent(
  config: EnterpriseIntegrationConfig,
  eventId: string,
  leaseId: string,
): void {
  transact(config, state => {
    const index = state.events.findIndex(entry => entry.eventId === eventId);
    if (index < 0) return;
    const entry = state.events[index]!;
    if (!safeLeaseEqual(entry.leaseId, leaseId)) {
      throw new Error("SIEM outbox delivery lease changed before acknowledgement.");
    }
    state.events.splice(index, 1);
  });
}

export function failEnterpriseSiemEvent(
  config: EnterpriseIntegrationConfig,
  eventId: string,
  leaseId: string,
  error: unknown,
): void {
  transact(config, state => {
    const entry = state.events.find(candidate => candidate.eventId === eventId);
    if (!entry) return;
    if (!safeLeaseEqual(entry.leaseId, leaseId)) {
      throw new Error("SIEM outbox delivery lease changed before retry scheduling.");
    }
    entry.attempts += 1;
    const delayMs = Math.min(300_000, 1_000 * (2 ** Math.min(entry.attempts, 8)));
    entry.nextAttemptAt = Date.now() + delayMs;
    entry.lastError = sanitizeErrorText(error);
    delete entry.leaseId;
    delete entry.leaseUntil;
  });
}

export function getEnterpriseSiemQueueEntry(
  config: EnterpriseIntegrationConfig,
  eventId: string,
): EnterpriseSiemQueueEntry | null {
  const entry = snapshot(config).events.find(candidate => candidate.eventId === eventId);
  return entry ? structuredClone(entry) : null;
}

export function getEnterpriseSiemQueueStatus(config: EnterpriseIntegrationConfig): EnterpriseSiemQueueStatus {
  const state = snapshot(config);
  const pending = [...state.events].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let next: number | undefined;
  for (const entry of pending) {
    if (next === undefined || entry.nextAttemptAt < next) next = entry.nextAttemptAt;
  }
  return {
    pending: pending.length,
    ...(pending[0] ? { oldestCreatedAt: pending[0].createdAt } : {}),
    ...(next !== undefined ? { nextRetryAt: new Date(next).toISOString() } : {}),
    leased: pending.filter(entry => (entry.leaseUntil ?? 0) > Date.now()).length,
  };
}

export function listDueEnterpriseSiemEventIds(
  config: EnterpriseIntegrationConfig,
  limit = 50,
  now = Date.now(),
): string[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("SIEM outbox batch limit must be between 1 and 500.");
  assertValidEpochMs(now);
  return snapshot(config).events
    .filter(entry => entry.nextAttemptAt <= now && (!entry.leaseUntil || entry.leaseUntil <= now))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, limit)
    .map(entry => entry.eventId);
}
