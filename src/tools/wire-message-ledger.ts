// Durable message/thread ledger + reply-ownership lease.
//
// Closes four contract gaps found in the forensic pass, verified against the
// real deployment (one loopback relay, every Wire peer a same-machine
// process):
//
//  1. No lifecycle states existed beyond the transport ACK. This module adds
//     the full state machine the contract requires: created -> queued ->
//     transport_delivered -> agent_injected -> agent_acknowledged -> working
//     -> answered (or rejected/cancelled), persisted to disk so it survives
//     a process crash/restart.
//  2. "Every active session sees it, exactly one replies" was structurally
//     impossible: the relay pushes to `senders.first()` only, and identity is
//     per-process. This module's CLAIM operation is a race-safe, atomic,
//     PID-fenced lease (same primitive as svelka-lock's file lock): every
//     live session of a logical peer can observe an inbound message (via
//     wire-fanout.ts delivering to each of them independently), but only the
//     session that wins the claim proceeds to reply. A dead owner's lease is
//     detected by PID liveness and taken over automatically, exactly like a
//     stale svelka-lock.
//  3. No thread concept existed at all. A thread groups every message that
//     shares an objective/correlation id; A->ALL broadcast reuses the SAME
//     thread type (see wire-fanout.ts) with independent per-recipient state.
//  4. Rejections were silent. A `rejected` state here IS the visible record
//     the contract requires (§11): it is written to disk and readable by
//     the sender-facing outbox/observability layer, not just swallowed.
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { runtimeHome } from "../profile/runtime.ts";
import { assertWireStorePathsSafe, wireStorageKey } from "./wire-store-path.ts";

/**
 * Full durable lifecycle. `transport_delivered` is the relay/WS-ack layer
 * ONLY (never conflated with agent semantics, see wire-outbox.ts's own
 * comment on the same distinction, sender-side). Everything from
 * `agent_injected` onward is written by the RECEIVING session, because only
 * it can know whether the model actually saw the message.
 */
export type MessageState =
	| "created"
	| "queued"
	| "transport_delivered"
	| "agent_injected"
	| "agent_acknowledged"
	| "working"
	| "answered"
	| "rejected"
	| "cancelled";

const TERMINAL_STATES = new Set<MessageState>(["answered", "rejected", "cancelled"]);

export interface LedgerMessage {
	id: string; // the Wire message id (matches AgentMessage.id / WireMessage.id)
	threadId: string;
	from: string;
	to: string; // logical peer id or hex session id
	kind: "ask" | "delegate" | "share" | "reply";
	text: string;
	state: MessageState;
	/** The hex session id currently holding the reply-ownership lease, if any. */
	replyOwnerSession?: string;
	replyOwnerPid?: number;
	/** Sahiplik anahtarı fan-out thread'i olduğunda gerçek taşıma kimliği. */
	requestId?: string;
	/** Lease expiry (ms epoch). Past this with no renewal, the lease is stale
	 *  and any live eligible session may re-claim it. */
	replyOwnerLeaseExpiresAt?: number;
	retryCount: number;
	lastError?: string;
	createdAt: number;
	updatedAt: number;
}

export interface ThreadRecord {
	threadId: string;
	objective: string;
	creator: string;
	participants: string[];
	createdAt: number;
	updatedAt: number;
	resolved: boolean;
}

function svelkaDir(home: string): string {
	return resolveNakataStateDir(home);
}
function ledgerDir(home: string): string {
	return join(svelkaDir(home), "wire-ledger");
}
function messagesDir(home: string): string {
	return join(ledgerDir(home), "messages");
}
function threadsDir(home: string): string {
	return join(ledgerDir(home), "threads");
}
function messagePath(home: string, id: string): string {
	return join(messagesDir(home), `${wireStorageKey(id)}.json`);
}
function threadPath(home: string, threadId: string): string {
	return join(threadsDir(home), `${wireStorageKey(threadId)}.json`);
}
function assertLedgerPathSafe(home: string, path: string): void {
	assertWireStorePathsSafe("wire ledger", svelkaDir(home), ledgerDir(home), dirname(path), path);
}
function ensureLedgerDirectory(home: string, dir: string): void {
	assertLedgerPathSafe(home, dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertLedgerPathSafe(home, dir);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as { code?: string }).code === "EPERM";
	}
}

function atomicWrite(home: string, path: string, data: unknown): void {
	assertLedgerPathSafe(home, path);
	const tmp = `${path}.tmp.${randomUUID()}`;
	try {
		writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
		assertLedgerPathSafe(home, path);
		renameSync(tmp, path);
	} catch (error) {
		try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
		throw error;
	}
}

/** JSON kayıtlarını korur; tüm oku-değiştir-yaz işlemlerini süreçler arasında
 * serileştirir. Süreç ölürse SQLite işletim sistemi kilidini bırakır. */
function withLedgerLock<T>(home: string, action: (db: Database) => T): T {
	ensureLedgerDirectory(home, ledgerDir(home));
	const lockPath = join(ledgerDir(home), "mutation-lock.sqlite");
	assertLedgerPathSafe(home, lockPath);
	const db = new Database(lockPath);
	try {
		db.exec("PRAGMA busy_timeout=5000");
		return db.transaction(() => action(db)).immediate();
	} finally { db.close(); }
}

function ensureMsgIndexSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS msg_idx (
			filename TEXT PRIMARY KEY,
			id TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			req_key TEXT NOT NULL,
			reply_owner_session TEXT,
			from_peer TEXT
		);
		CREATE TABLE IF NOT EXISTS msg_idx_meta (
			key TEXT PRIMARY KEY,
			val TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_msg_thread ON msg_idx(thread_id);
		CREATE INDEX IF NOT EXISTS idx_msg_req ON msg_idx(req_key, reply_owner_session);
	`);
}

function getMetaMtime(db: Database): string | null {
	return (
		db
			.query<{ val: string }, []>(
				"SELECT val FROM msg_idx_meta WHERE key = 'dir_mtime_ms'",
			)
			.get()?.val ?? null
	);
}

function setMetaMtime(db: Database, mtimeMs: number): void {
	db.query(
		"INSERT OR REPLACE INTO msg_idx_meta (key, val) VALUES ('dir_mtime_ms', ?)",
	).run(String(mtimeMs));
}

function upsertMsgIndexRow(
	db: Database,
	filename: string,
	record: LedgerMessage,
): void {
	db.query(
		"INSERT OR REPLACE INTO msg_idx (filename, id, thread_id, req_key, reply_owner_session, from_peer) VALUES (?, ?, ?, ?, ?, ?)",
	).run(
		filename,
		record.id,
		record.threadId,
		record.requestId ?? record.id,
		record.replyOwnerSession ?? null,
		record.from,
	);
}

function deleteMsgIndexRow(db: Database, filename: string): void {
	db.query("DELETE FROM msg_idx WHERE filename = ?").run(filename);
}

function reconcileMsgIndex(db: Database, home: string, dir: string): void {
	const diskNames = new Set<string>();
	for (const name of readdirSync(dir)) {
		if (name.endsWith(".json")) diskNames.add(name);
	}
	const indexedRows = db
		.query<{ filename: string }, []>("SELECT filename FROM msg_idx")
		.all();
	const indexedNames = new Set<string>(indexedRows.map((r) => r.filename));
	for (const name of indexedNames) {
		if (!diskNames.has(name)) deleteMsgIndexRow(db, name);
	}
	for (const name of diskNames) {
		if (!indexedNames.has(name)) {
			const rec = readJson<LedgerMessage>(home, join(dir, name));
			if (rec && typeof rec.id === "string" && typeof rec.threadId === "string") {
				upsertMsgIndexRow(db, name, rec);
			}
		}
	}
	setMetaMtime(db, statSync(dir).mtimeMs);
}

function syncMsgIndexInTx(db: Database, home: string, dir: string): void {
	ensureMsgIndexSchema(db);
	const currentMtime = String(statSync(dir).mtimeMs);
	if (getMetaMtime(db) === currentMtime) return;
	reconcileMsgIndex(db, home, dir);
}

function withMsgIndexRead<T>(
	home: string,
	dir: string,
	queryFn: (db: Database) => T,
): T {
	ensureLedgerDirectory(home, ledgerDir(home));
	const lockPath = join(ledgerDir(home), "mutation-lock.sqlite");
	assertLedgerPathSafe(home, lockPath);
	const db = new Database(lockPath);
	try {
		db.exec("PRAGMA busy_timeout=5000");
		const currentMtime = String(statSync(dir).mtimeMs);
		let inSync = false;
		try {
			inSync = getMetaMtime(db) === currentMtime;
		} catch {
			inSync = false;
		}
		if (!inSync) {
			db.transaction(() => {
				syncMsgIndexInTx(db, home, dir);
			}).immediate();
		}
		return queryFn(db);
	} finally {
		db.close();
	}
}

function readJson<T>(home: string, path: string): T | null {
	assertLedgerPathSafe(home, path);
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return null;
	}
}

/** Create (or upsert, idempotently) a thread record. Re-creating an existing
 *  thread id with the same objective is a no-op on the stored fields other
 *  than `updatedAt`. */
export function ensureThread(
	threadId: string,
	objective: string,
	creator: string,
	participants: string[],
	home: string = runtimeHome(),
): ThreadRecord {
	return withLedgerLock(home, () => {
	ensureLedgerDirectory(home, threadsDir(home));
	const path = threadPath(home, threadId);
	const existing = readJson<ThreadRecord>(home, path);
	const now = Date.now();
	const merged: ThreadRecord = existing
		? {
				...existing,
				participants: Array.from(new Set([...existing.participants, ...participants])),
				updatedAt: now,
			}
		: {
				threadId,
				objective,
				creator,
				participants: Array.from(new Set(participants)),
				createdAt: now,
				updatedAt: now,
				resolved: false,
			};
	atomicWrite(home, path, merged);
	return merged;
	});
}

export function readThread(threadId: string, home: string = runtimeHome()): ThreadRecord | null {
	return readJson<ThreadRecord>(home, threadPath(home, threadId));
}

/** Mark a thread resolved once its objective is complete (contract §10). */
export function resolveThread(threadId: string, home: string = runtimeHome()): void {
	withLedgerLock(home, () => {
	const path = threadPath(home, threadId);
	const existing = readJson<ThreadRecord>(home, path);
	if (!existing) return;
	atomicWrite(home, path, { ...existing, resolved: true, updatedAt: Date.now() });
	});
}

/** Record (or update) an inbound message's ledger entry. Called at every
 *  lifecycle transition; always the full record so a reader never sees a
 *  partially-applied state. */
export function recordMessage(record: LedgerMessage, home: string = runtimeHome()): void {
	withLedgerLock(home, (db) => writeMessage(record, home, db));
}

function writeMessage(record: LedgerMessage, home: string, db: Database): void {
	const dir = messagesDir(home);
	ensureLedgerDirectory(home, dir);
	ensureMsgIndexSchema(db);
	const metaMtime = getMetaMtime(db);
	const preMtime = String(statSync(dir).mtimeMs);
	const wasInSync =
		metaMtime === preMtime ||
		(metaMtime === null && readdirSync(dir).length === 0);
	atomicWrite(home, messagePath(home, record.id), record);
	upsertMsgIndexRow(db, `${wireStorageKey(record.id)}.json`, record);
	if (wasInSync) {
		setMetaMtime(db, statSync(dir).mtimeMs);
	}
}

export function readMessage(id: string, home: string = runtimeHome()): LedgerMessage | null {
	return readJson<LedgerMessage>(home, messagePath(home, id));
}

/**
 * Idempotently ensure a ledger record exists for an inbound message before
 * claiming reply ownership on it. Safe to call from every live session that
 * observes the same message (e.g. a fan-out's shared thread id, or a 1:1
 * message keyed by its own id): the FIRST caller creates the `created`
 * record, every subsequent caller's identical create is a no-op (the
 * existing record is returned unchanged) so no session's view of state,
 * confidence, or lease is clobbered by a late-arriving duplicate observe.
 */
export function ensureMessage(
	input: Pick<LedgerMessage, "id" | "threadId" | "from" | "to" | "kind" | "text">,
	home: string = runtimeHome(),
): LedgerMessage {
	return withLedgerLock(home, (db) => {
	const existing = readMessage(input.id, home);
	if (existing) return existing;
	const now = Date.now();
	const record: LedgerMessage = {
		...input,
		state: "agent_injected",
		retryCount: 0,
		createdAt: now,
		updatedAt: now,
	};
	writeMessage(record, home, db);
	return record;
	});
}

/** Every message in a thread, oldest first (for a chatroom-style view). */
export function listThreadMessages(threadId: string, home: string = runtimeHome()): LedgerMessage[] {
	const dir = messagesDir(home);
	assertLedgerPathSafe(home, dir);
	if (!existsSync(dir)) return [];
	return withMsgIndexRead(home, dir, (db) => {
		const rows = db
			.query<{ filename: string }, [string]>(
				"SELECT filename FROM msg_idx WHERE thread_id = ?",
			)
			.all(threadId);
		const out: LedgerMessage[] = [];
		for (const { filename } of rows) {
			const record = readJson<LedgerMessage>(home, join(dir, filename));
			if (!record) {
				deleteMsgIndexRow(db, filename);
				continue;
			}
			if (record.threadId === threadId) out.push(record);
		}
		return out.sort((a, b) => a.createdAt - b.createdAt);
	});
}

/** Default lease duration: long enough to cover an immediate-ack + a bounded
 *  investigation turn, short enough that a genuinely dead owner is retaken
 *  quickly. Callers doing long-running work should renew via
 *  claimReplyOwnership() again before it expires. */
export const DEFAULT_LEASE_MS = 5 * 60_000;

export type ClaimResult =
	| { claimed: true; message: LedgerMessage }
	| { claimed: false; ownerSession: string; message: LedgerMessage };

/**
 * Race-safe reply-ownership claim. Exactly one of several concurrently
 * live sessions of the same logical peer wins: whichever call observes no
 * live, unexpired lease first. This is the mechanism the contract requires
 * instead of "first WebSocket connection silently wins": it is observable
 * (the ledger record IS the observable state), PID-fenced (a claimant that
 * dies leaves a lease that expires and is provably takeable by pid-liveness
 * OR by wall-clock expiry, whichever a caller chooses to honor), and
 * recoverable (any later live session can call this again after expiry).
 *
 * Okuma, canlılık kontrolü ve yazma aynı SQLite yazma kilidi altında yapılır.
 */
export function claimReplyOwnership(
	messageId: string,
	sessionId: string,
	ownerPid: number,
	home: string = runtimeHome(),
	leaseMs: number = DEFAULT_LEASE_MS,
	requestId?: string,
): ClaimResult {
	return withLedgerLock(home, (db) => {
	const existing = readMessage(messageId, home);
	if (!existing) {
		throw new Error(`claimReplyOwnership: unknown message ${messageId}`);
	}
	const now = Date.now();
	if (TERMINAL_STATES.has(existing.state)) return { claimed: false, ownerSession: existing.replyOwnerSession ?? "", message: existing };
	const leaseAlive =
		existing.replyOwnerSession &&
		existing.replyOwnerLeaseExpiresAt &&
		existing.replyOwnerLeaseExpiresAt > now &&
		(!existing.replyOwnerPid || pidAlive(existing.replyOwnerPid));
	if (leaseAlive && existing.replyOwnerSession !== sessionId) {
		return { claimed: false, ownerSession: existing.replyOwnerSession!, message: existing };
	}
	const updated: LedgerMessage = {
		...existing,
		replyOwnerSession: sessionId,
		replyOwnerPid: ownerPid,
		requestId: requestId ?? existing.requestId ?? messageId,
		replyOwnerLeaseExpiresAt: now + leaseMs,
		updatedAt: now,
	};
	writeMessage(updated, home, db);
	return { claimed: true, message: updated };
	});
}

/** Explicitly release a lease early (e.g. the owner decides not to answer
 *  after all, or is shutting down cleanly) so another live session does not
 *  have to wait out the full lease window. */
export function releaseReplyOwnership(
	messageId: string,
	sessionId: string,
	home: string = runtimeHome(),
): void {
	withLedgerLock(home, (db) => {
	const existing = readMessage(messageId, home);
	if (!existing || existing.replyOwnerSession !== sessionId) return;
	writeMessage(
		{ ...existing, replyOwnerSession: undefined, replyOwnerPid: undefined, replyOwnerLeaseExpiresAt: undefined, updatedAt: Date.now() },
		home,
		db,
	);
	});
}

/** Yalnız geçerli sahip ilerletebilir; geç ACK bitmiş işi yeniden açamaz. */
export function advanceOwnedMessage(
	id: string, session: string, state: "agent_acknowledged" | "working" | "answered" | "cancelled",
	home: string = runtimeHome(),
): boolean {
	return withLedgerLock(home, (db) => {
		const existing = readMessage(id, home);
		if (!existing || existing.replyOwnerSession !== session || TERMINAL_STATES.has(existing.state)) return false;
		if ((existing.replyOwnerLeaseExpiresAt ?? 0) <= Date.now()) return false;
		if (state === "agent_acknowledged" && existing.state === "working") return false;
		writeMessage({ ...existing, state, updatedAt: Date.now() }, home, db);
		return true;
	});
}

/** Gerçek yanıtın taşıma onayından sonra çağrılır; ACK bu yolu kullanmaz. */
export function completeDeliveredReply(requestId: string, session: string, recipient: string, home: string = runtimeHome()): void {
	withLedgerLock(home, (db) => {
		const dir = messagesDir(home);
		assertLedgerPathSafe(home, dir);
		if (!existsSync(dir)) return;
		syncMsgIndexInTx(db, home, dir);
		const rows = db
			.query<{ filename: string }, [string, string, string]>(
				"SELECT filename FROM msg_idx WHERE req_key = ? AND reply_owner_session = ? AND from_peer = ?",
			)
			.all(requestId, session, recipient);
		for (const { filename } of rows) {
			const message = readJson<LedgerMessage>(home, join(dir, filename));
			if (!message) {
				deleteMsgIndexRow(db, filename);
				continue;
			}
			if ((message.requestId ?? message.id) !== requestId || message.replyOwnerSession !== session || message.from !== recipient) continue;
			if (message.state !== "answered") {
				if (TERMINAL_STATES.has(message.state)) continue;
				writeMessage({ ...message, state: "answered", updatedAt: Date.now() }, home, db);
			}
			const thread = readThread(message.threadId, home);
			if (thread && !thread.resolved) atomicWrite(home, threadPath(home, thread.threadId), { ...thread, resolved: true, updatedAt: Date.now() });
		}
	});
}

export function findOwnedRequest(requestId: string, session: string, home: string = runtimeHome()): LedgerMessage | null {
	const dir = messagesDir(home);
	assertLedgerPathSafe(home, dir);
	if (!existsSync(dir)) return null;
	return withMsgIndexRead(home, dir, (db) => {
		const rows = db
			.query<{ filename: string }, [string, string]>(
				"SELECT filename FROM msg_idx WHERE req_key = ? AND reply_owner_session = ?",
			)
			.all(requestId, session);
		for (const { filename } of rows) {
			const message = readJson<LedgerMessage>(home, join(dir, filename));
			if (!message) {
				deleteMsgIndexRow(db, filename);
				continue;
			}
			if ((message.requestId ?? message.id) === requestId && message.replyOwnerSession === session) return message;
		}
		return null;
	});
}

/** True when the given message's lease has expired (or never existed) and is
 *  therefore open for a fresh claim. */
export function leaseIsOpen(message: LedgerMessage, now: number = Date.now()): boolean {
	return (
		!message.replyOwnerSession ||
		!message.replyOwnerLeaseExpiresAt ||
		message.replyOwnerLeaseExpiresAt <= now
	);
}

export { TERMINAL_STATES, pidAlive as ledgerPidAlive };
