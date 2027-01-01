// Svelka JSONL session store (internal implementation).
//
// Layout:
//   ~/.svelka/projects/<base64url-of-cwd>/<uuid>.jsonl
//
// Each file line is a PersistedMessage (ConversationMessage + timestamp +
// metadata). Append-safe: we open in 'a' mode so concurrent writes do not
// truncate. Crash-safe: a trailing partial/corrupt line is skipped silently.
//
// Security: session id from user input is validated against UUID charset
// before path use (no path traversal).

import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	realpathSync,
	rmSync,
	statSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { open as openFile, readFile } from "node:fs/promises";
import { runtimeHome } from "../profile/runtime.ts";
import { dirname, join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import type { ConversationMessage } from "../types/core.ts";
import type {
	ListSessionsOptions,
	PersistedMessage,
	SessionHandle,
	SessionListEntry,
} from "./types.ts";
import { sanitizeToolPairing } from "../provider/message-sanitize.ts";
import { allocateAndSaveSessionSeq, loadSessionMetaByPath, saveSessionMeta, type SessionMeta } from "./meta.ts";
import { withDirLock } from "../utils/dir-lock.ts";

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** UUID v4 pattern, used to validate untrusted session ids (prevents path traversal). */
const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SESSION_TAIL_CHUNK_BYTES = 64 * 1024;
const SESSION_TAIL_MAX_LINE_BYTES = 16 * 1024 * 1024;
const SESSION_TAIL_MAX_SCAN_BYTES = 64 * 1024 * 1024;

/** Validate a session id before using it in a path. */
export function isValidSessionId(id: string): boolean {
	return UUID_PATTERN.test(id);
}

/**
 * Encode a cwd to a safe base64url directory name.
 * base64url (RFC 4648 §5): `+` → `-`, `/` → `_`, no padding `=`.
 */
export function encodeCwd(cwd: string): string {
	return Buffer.from(cwd, "utf8")
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/**
 * Decode a base64url-encoded cwd back to the original path.
 * Returns the decoded string; throws on invalid base64url input.
 */
export function decodeCwd(encoded: string): string {
	// Restore standard base64: `-` → `+`, `_` → `/`, re-add padding.
	const std =
		encoded.replace(/-/g, "+").replace(/_/g, "/") +
		"=".repeat((4 - (encoded.length % 4)) % 4);
	return Buffer.from(std, "base64").toString("utf8");
}

/** Canonical cwd for session identity: symlinked aliases (/var vs
 * /private/var on macOS) must map to one project dir, matching the
 * attestation side which already realpaths. Falls back to resolve() when
 * the directory does not (yet) exist. */
export function canonicalSessionCwd(cwd: string): string {
	try { return realpathSync(cwd); } catch { return resolve(cwd); }
}

/** Absolute path of the per-project session directory. */
export function projectDir(cwd: string, home: string = runtimeHome()): string {
	return join(home, ".svelka", "projects", encodeCwd(canonicalSessionCwd(cwd)));
}

/** Absolute path of a single session file. */
export function resolveSessionPath(
	cwd: string,
	id: string,
	home: string = runtimeHome(),
): string {
	return join(projectDir(cwd, home), `${id}.jsonl`);
}

// ---------------------------------------------------------------------------
// Core API
// ---------------------------------------------------------------------------

/**
 * Create a new session for `cwd`.
 * mkdir -p's the project directory on first call.
 * Returns { id, path }, the caller should hold onto `id` to append messages.
 */
export function createSession(
	cwd: string,
	home: string = runtimeHome(),
): SessionHandle {
	const id = randomUUID();
	const dir = projectDir(cwd, home);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const path = join(dir, `${id}.jsonl`);
	// Assign a monotonic sequence number for this project. getNextSeq (scan) and
	// saveSessionMeta (write) must be ATOMIC across processes: two svelka tabs
	// opened in the same project can both call createSession within the same
	// instant, both read the same "max seq so far", and both persist the same
	// seq+1 — a real TOCTOU race, reproduced with two genuinely concurrent OS
	// processes. That collision makes seq ambiguous forever after: /sessions
	// shows two entries as the same "#N", and /resume N silently resolves to
	// whichever one happens to sort first, discarding the other's numeric
	// shortcut with no error. withDirLock (already used by advisor/store.ts and
	// lifecycle/obligation-store.ts for the same class of problem) makes the
	// scan+write one atomic unit per project directory, so a second process's
	// scan can only observe the first process's seq after it has committed.
	withDirLock(join(dir, ".seq.lock"), () => {
		allocateAndSaveSessionSeq(cwd, id, Date.now(), home);
	});
	onSessionCreatedOrUpdated(dir, id);
	return { id, path };
}

/**
 * Append a single ConversationMessage to a session file.
 *
 * The message is enriched with `timestamp` (ISO 8601 now) and an optional
 * `metadata` field before being written. O_APPEND (appendFileSync) guarantees
 * each write starts at end-of-file, so a single record is never truncated by a
 * concurrent writer; it does NOT guarantee non-interleaving for writes larger
 * than PIPE_BUF (~4 KB) across processes. Svelka writes one session per process,
 * so this is not an issue here; multi-process writers would need flock.
 *
 * `session` can be a SessionHandle or just { path: string }.
 */
export function appendMessage(
	session: SessionHandle | { path: string },
	msg: ConversationMessage,
	metadata?: Record<string, unknown>,
): void {
	const persisted: PersistedMessage = {
		...msg,
		timestamp: new Date().toISOString(),
		...(metadata !== undefined ? { metadata } : {}),
	};
	// Synchronous append: persistence must be observable immediately by a
	// following readSession (compaction, session reload). An async appendFile
	// races the read and can silently drop the just-written record under load.
	appendFileSync(session.path, JSON.stringify(persisted) + "\n", {
		encoding: "utf8",
		mode: 0o600,
	});
	chmodSync(session.path, 0o600);
	onSessionAppended(session.path);
}

/**
 * Overwrite a file ATOMICALLY: write a sibling temp file, fsync-less rename over
 * the target. rename(2) is atomic on the same filesystem, so a crash, kill, or
 * disk-full mid-write leaves the ORIGINAL intact instead of a half-written,
 * truncated file (an in-place writeFileSync could silently drop most of a session
 * on a bad-luck crash during compaction). The temp sits in the same directory so
 * the rename never crosses a filesystem boundary. A crash between write and
 * rename leaks a .tmp file, harmless next to a lost history.
 */
function atomicWriteFile(path: string, content: string): void {
	const tmp = `${path}.tmp.${process.pid}`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, path);
	chmodSync(path, 0o600);
}

/**
 * Overwrite a session file with a new message list (used after compaction so the
 * compacted history is the on-disk source of truth, not just an in-memory view).
 */
export function rewriteSession(
	session: SessionHandle | { path: string },
	messages: ConversationMessage[],
): void {
	// Sanitize on the way to disk: compaction can split a tool-call/tool_result
	// pair across the OLD/RECENT boundary, which would persist an orphan and 400
	// every later turn. Dropping it here keeps the stored history always valid.
	const clean = sanitizeToolPairing(messages);
	const now = new Date().toISOString();
	const body = clean
		.map((m) => JSON.stringify({ ...m, timestamp: now } as PersistedMessage))
		.join("\n");
	atomicWriteFile(session.path, body.length ? `${body}\n` : "");
	invalidateTranscriptIndex(session.path);
	onSessionCreatedOrUpdatedPath(session.path);
}

/**
 * Repair a stored session IN PLACE so its tool-call pairing is valid: drop orphan
 * tool_results and strip dangling toolCalls (the same fix the providers apply at
 * send time, but persisted so a 400 can never replay even if an older binary
 * forgets to sanitize on the wire). Original timestamps/metadata are preserved
 * (unlike rewriteSession, which restamps), so /cost and timelines stay accurate.
 * Returns how many messages were DROPPED. Note a repair can also strip a dangling
 * toolCall from a multi-call assistant turn IN PLACE (no message dropped): that
 * still rewrites the file, so `removed` can be 0 while a write happened.
 */
export function repairSession(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
): { removed: number } {
	if (!isValidSessionId(id)) return { removed: 0 };
	const before = readSession(id, cwd, home);
	if (before.length === 0) return { removed: 0 };
	// sanitize preserves each kept object (spread), so PersistedMessage timestamps
	// and metadata ride through untouched.
	const after = sanitizeToolPairing(before) as PersistedMessage[];
	// Detect ANY change, not just a length drop: sanitize can strip a dangling
	// toolCall from a multi-call turn in place (assistant [c1,c2] -> [c1] is one
	// message either way). A length-only guard left that dangling call on disk to
	// 400 on a later replay. Length-equal means only in-place edits, so messages
	// stay index-aligned and a per-index compare is valid.
	const changed =
		after.length !== before.length ||
		after.some((m, i) => JSON.stringify(m) !== JSON.stringify(before[i]));
	if (!changed) return { removed: 0 };
	const path = resolveSessionPath(cwd, id, home);
	const body = after.map((m) => JSON.stringify(m)).join("\n");
	atomicWriteFile(path, body.length ? `${body}\n` : "");
	invalidateTranscriptIndex(path);
	onSessionCreatedOrUpdatedPath(path);
	return { removed: before.length - after.length };
}

/**
 * Read messages from a session file.
 * Tolerates trailing partial/corrupt lines (skips them silently).
 * Returns empty array if the file does not exist or cannot be read.
 *
 * With `maxTail`, scan backwards in fixed-size chunks instead of materializing
 * the whole file. A bounded byte window and per-line limit also prevent one
 * enormous tool result from defeating the message-count cap. The on-disk
 * history is never changed.
 */
export function readSession(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
	maxTail?: number,
): PersistedMessage[] {
	if (!isValidSessionId(id)) return [];
	const path = resolveSessionPath(cwd, id, home);
	const tailLimit = normalizeTailLimit(maxTail);
	if (tailLimit === 0) return [];
	if (tailLimit !== undefined) {
		try {
			return readSessionTail(path, tailLimit);
		} catch {
			return [];
		}
	}
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return [];
	}

	return parseSession(raw, maxTail);
}

/** Async variant for UI paths so a large transcript cannot block input/render. */
export async function readSessionAsync(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
	maxTail?: number,
): Promise<PersistedMessage[]> {
	if (!isValidSessionId(id)) return [];
	const path = resolveSessionPath(cwd, id, home);
	const tailLimit = normalizeTailLimit(maxTail);
	if (tailLimit === 0) return [];
	if (tailLimit !== undefined) {
		try {
			return await readSessionTailAsync(path, tailLimit);
		} catch {
			return [];
		}
	}
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return [];
	}
	return parseSessionAsync(raw, maxTail);
}

function normalizeTailLimit(maxTail?: number): number | undefined {
	if (maxTail === undefined || !Number.isFinite(maxTail)) return undefined;
	return Math.max(0, Math.floor(maxTail));
}

type ReverseTailState = {
	fragments: Buffer[];
	lineBytes: number;
	oversized: boolean;
	messages: PersistedMessage[];
	limit: number;
};

function persistedMessageFromLine(line: Buffer): PersistedMessage | undefined {
	const trimmed = line.toString("utf8").trim();
	if (!trimmed) return undefined;
	try {
		const obj: unknown = JSON.parse(trimmed);
		if (
			obj !== null &&
			typeof obj === "object" &&
			"type" in (obj as object) &&
			"timestamp" in (obj as object)
		) {
			return obj as PersistedMessage;
		}
	} catch {
		// Corrupt or partial line: keep scanning toward older valid messages.
	}
	return undefined;
}

function appendReverseFragment(state: ReverseTailState, fragment: Buffer): void {
	if (state.oversized || fragment.length === 0) return;
	state.lineBytes += fragment.length;
	if (state.lineBytes > SESSION_TAIL_MAX_LINE_BYTES) {
		state.oversized = true;
		state.fragments = [];
		return;
	}
	state.fragments.push(fragment);
}

function finishReverseLine(
	state: ReverseTailState,
	prefix: Buffer,
): boolean {
	appendReverseFragment(state, prefix);
	if (!state.oversized) {
		const ordered = [...state.fragments].reverse();
		const message = persistedMessageFromLine(
			Buffer.concat(ordered, state.lineBytes),
		);
		if (message) state.messages.push(message);
	}
	state.fragments = [];
	state.lineBytes = 0;
	state.oversized = false;
	return state.messages.length >= state.limit;
}

function consumeReverseChunk(state: ReverseTailState, chunk: Buffer): boolean {
	let end = chunk.length;
	for (let i = chunk.length - 1; i >= 0; i--) {
		if (chunk[i] !== 0x0a) continue;
		if (finishReverseLine(state, chunk.subarray(i + 1, end))) return true;
		end = i;
	}
	appendReverseFragment(state, chunk.subarray(0, end));
	return false;
}

function readSessionTail(path: string, limit: number): PersistedMessage[] {
	const fileSize = statSync(path).size;
	const scanBytes = Math.min(fileSize, SESSION_TAIL_MAX_SCAN_BYTES);
	const scanStart = fileSize - scanBytes;
	const state: ReverseTailState = {
		fragments: [],
		lineBytes: 0,
		oversized: false,
		messages: [],
		limit,
	};
	const fd = openSync(path, "r");
	try {
		let position = fileSize;
		while (position > scanStart && state.messages.length < limit) {
			const length = Math.min(SESSION_TAIL_CHUNK_BYTES, position - scanStart);
			position -= length;
			const chunk = Buffer.allocUnsafe(length);
			const bytesRead = readSync(fd, chunk, 0, length, position);
			if (bytesRead <= 0) break;
			if (consumeReverseChunk(state, chunk.subarray(0, bytesRead))) break;
		}
		if (state.messages.length < limit && scanStart === 0) {
			finishReverseLine(state, Buffer.alloc(0));
		}
	} finally {
		closeSync(fd);
	}
	return state.messages.reverse();
}

async function readSessionTailAsync(
	path: string,
	limit: number,
): Promise<PersistedMessage[]> {
	const handle = await openFile(path, "r");
	try {
		const fileSize = (await handle.stat()).size;
		const scanBytes = Math.min(fileSize, SESSION_TAIL_MAX_SCAN_BYTES);
		const scanStart = fileSize - scanBytes;
		const state: ReverseTailState = {
			fragments: [],
			lineBytes: 0,
			oversized: false,
			messages: [],
			limit,
		};
		let position = fileSize;
		while (position > scanStart && state.messages.length < limit) {
			const length = Math.min(SESSION_TAIL_CHUNK_BYTES, position - scanStart);
			position -= length;
			const chunk = Buffer.allocUnsafe(length);
			const { bytesRead } = await handle.read(chunk, 0, length, position);
			if (bytesRead <= 0) break;
			if (consumeReverseChunk(state, chunk.subarray(0, bytesRead))) break;
		}
		if (state.messages.length < limit && scanStart === 0) {
			finishReverseLine(state, Buffer.alloc(0));
		}
		return state.messages.reverse();
	} finally {
		await handle.close();
	}
}

function parseSession(raw: string, maxTail?: number): PersistedMessage[] {
	const messages: PersistedMessage[] = [];
	// Drop-from-front once we exceed the cap: keeps the array size bounded so
	// peak memory stays flat even when the file is enormous.
	const keep = maxTail ?? Infinity;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let obj: unknown;
		try {
			obj = JSON.parse(trimmed);
		} catch {
			// corrupt / partial trailing line, skip
			continue;
		}
		if (
			obj !== null &&
			typeof obj === "object" &&
			"type" in (obj as object) &&
			"timestamp" in (obj as object)
		) {
			messages.push(obj as PersistedMessage);
			if (messages.length > keep) messages.shift();
		}
	}
	return messages;
}

async function parseSessionAsync(
	raw: string,
	maxTail?: number,
): Promise<PersistedMessage[]> {
	const messages: PersistedMessage[] = [];
	// Drop-from-front once we exceed the cap (same bounded-memory behaviour as
	// the sync parser, so a huge resume cannot balloon the footprint).
	const keep = maxTail ?? Infinity;
	const lines = raw.split("\n");
	for (let i = 0; i < lines.length; i++) {
		// Parsing a very long session is CPU work too. Yield periodically so input,
		// timers and terminal paint continue while the transcript is reconstructed.
		if (i > 0 && i % 256 === 0) {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		}
		const trimmed = lines[i]!.trim();
		if (!trimmed) continue;
		try {
			const obj: unknown = JSON.parse(trimmed);
			if (
				obj !== null &&
				typeof obj === "object" &&
				"type" in (obj as object) &&
				"timestamp" in (obj as object)
			) {
				messages.push(obj as PersistedMessage);
				if (messages.length > keep) messages.shift();
			}
		} catch {
			// corrupt / partial trailing line, skip
		}
	}
	return messages;
}

/** Fork a session without changing the source transcript. Index is zero-based. */
export function forkSessionAt(
	id: string,
	messageIndex: number,
	cwd: string,
	home: string = runtimeHome(),
): SessionHandle {
	if (
		!isValidSessionId(id) ||
		!Number.isInteger(messageIndex) ||
		messageIndex < 0
	) {
		throw new Error("Invalid session branch point");
	}
	const source = readSession(id, cwd, home);
	if (messageIndex >= source.length)
		throw new Error("Session branch point is out of range");
	const branch = createSession(cwd, home);
	const body = source
		.slice(0, messageIndex + 1)
		.map((message) => JSON.stringify(message))
		.join("\n");
	atomicWriteFile(branch.path, body ? `${body}\n` : "");
	invalidateTranscriptIndex(branch.path);
	onSessionCreatedOrUpdatedPath(branch.path);
	return branch;
}

/** Read at most `maxBytes` from the start of a file (bounded, never OOMs). */
function readPrefix(path: string, maxBytes: number): string {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(maxBytes);
		const n = readSync(fd, buf, 0, maxBytes, 0);
		return buf.subarray(0, n).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * Delete a session file and its sidecar files (.meta.json, .usage.json).
 * Returns true if the session file existed and was removed, false otherwise.
 * Does NOT throw; logs errors silently.
 */
export function deleteSession(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
): boolean {
	if (!isValidSessionId(id)) return false;
	const path = resolveSessionPath(cwd, id, home);
	let existed = false;
	try {
		rmSync(path, { force: true });
		existed = true;
	} catch {
		// file didn't exist; continue to clean up sidecars
	}
	// Remove sidecar files silently (they may not exist)
	try {
		rmSync(path.replace(/\.jsonl$/, ".meta.json"), { force: true });
	} catch {
		// ignore
	}
	try {
		rmSync(path.replace(/\.jsonl$/, ".usage.json"), { force: true });
	} catch {
		// ignore
	}
	try {
		rmSync(`${path}.idx`, { force: true });
	} catch {
		// ignore
	}
	invalidateTranscriptIndex(path);
	onSessionDeleted(dirname(path), id);
	return existed;
}

/** Mark a session archived or restore it without moving or rewriting history. */
export function setSessionArchived(
	id: string,
	cwd: string,
	archived: boolean,
	home: string = runtimeHome(),
): boolean {
	if (!isValidSessionId(id)) return false;
	const sessionPath = resolveSessionPath(cwd, id, home);
	try {
		statSync(sessionPath);
	} catch {
		return false;
	}
	saveSessionMeta(cwd, id, { archivedAt: archived ? Date.now() : undefined }, home);
	onSessionCreatedOrUpdated(dirname(sessionPath), id);
	return true;
}


/** Mark a JSONL-backed session closed, or clear the close marker when resumed. */
export function setSessionClosedAt(
	id: string,
	cwd: string,
	closedAt: number | undefined,
	home: string = runtimeHome(),
): boolean {
	if (!isValidSessionId(id)) return false;
	const path = resolveSessionPath(cwd, id, home);
	const metaPath = path.replace(/\.jsonl$/, ".meta.json");
	if (!existsSync(path) && !existsSync(metaPath)) return false;
	saveSessionMeta(cwd, id, { closedAt }, home);
	onSessionCreatedOrUpdated(dirname(path), id);
	return true;
}

// ---------------------------------------------------------------------------
// Per-project session metadata cache, .sessions-index.json, and O(1) lookup
// ---------------------------------------------------------------------------

const MAX_LOCAL_META_CACHE = 8192;
const MAX_LOCAL_META_BYTES = 4 * 1024;
const localMetaCache = new Map<string, { stamp: string; meta: SessionMeta }>();

function nonNegInt(value: unknown): number | undefined {
	return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

function loadSessionMetaFast(metaFilePath: string): SessionMeta {
	let st: Stats;
	try {
		st = lstatSync(metaFilePath);
	} catch {
		localMetaCache.delete(metaFilePath);
		return {};
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LOCAL_META_BYTES) {
		localMetaCache.delete(metaFilePath);
		return {};
	}
	const stamp = `${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
	const cached = localMetaCache.get(metaFilePath);
	if (cached !== undefined && cached.stamp === stamp) {
		return cached.meta;
	}
	try {
		const raw = readFileSync(metaFilePath, "utf8");
		const o = JSON.parse(raw) as Partial<SessionMeta>;
		const meta: SessionMeta = {
			title: typeof o.title === "string" ? o.title.slice(0, 80) : undefined,
			seq: Number.isSafeInteger(o.seq) && (o.seq as number) > 0 ? o.seq : undefined,
			createdAt: nonNegInt(o.createdAt),
			closedAt: nonNegInt(o.closedAt),
			archivedAt: nonNegInt(o.archivedAt),
		};
		if (localMetaCache.size >= MAX_LOCAL_META_CACHE) {
			const oldest = localMetaCache.keys().next().value;
			if (oldest !== undefined) localMetaCache.delete(oldest);
		}
		localMetaCache.set(metaFilePath, { stamp, meta });
		return meta;
	} catch {
		localMetaCache.delete(metaFilePath);
		return {};
	}
}

const SESSIONS_INDEX_FILE = ".sessions-index.json";
const SESSIONS_INDEX_VERSION = 1;
const MAX_SESSIONS_INDEX_BYTES = 32 * 1024 * 1024;
const SMALL_PROJECT_LIVE_THRESHOLD = 128;
const MAX_PROJECT_INDEX_CACHE = 32;

interface IndexedSessionRecord {
	id: string;
	mtimeMs: number;
	ctimeMs?: number;
	size?: number;
	ino?: number;
	createdAt?: number;
	seq?: number;
	title?: string;
	closedAt?: number;
	archivedAt?: number;
	hasMeta?: boolean;
	metaMtimeMs?: number;
	metaCtimeMs?: number;
	metaSize?: number;
	metaIno?: number;
	firstUserLine?: string;
	firstUserLineMtimeMs?: number;
}

interface ProjectIndexState {
	dirMtimeMs: number;
	dirCtimeMs: number;
	indexFileMtimeMs: number;
	checkedAt: number;
	entries: Map<string, IndexedSessionRecord>;
	sortedRecent?: IndexedSessionRecord[];
}

const projectIndexCache = new Map<string, ProjectIndexState>();

function setProjectIndexCache(dir: string, state: ProjectIndexState): void {
	if (projectIndexCache.has(dir)) projectIndexCache.delete(dir);
	else if (projectIndexCache.size >= MAX_PROJECT_INDEX_CACHE) {
		const oldest = projectIndexCache.keys().next().value;
		if (oldest !== undefined) projectIndexCache.delete(oldest);
	}
	projectIndexCache.set(dir, state);
}

function readSessionRecordFromDisk(
	dir: string,
	id: string,
	hasMetaFile: boolean,
): IndexedSessionRecord | undefined {
	const filePath = join(dir, `${id}.jsonl`);
	let st: Stats;
	try {
		st = statSync(filePath);
	} catch {
		return undefined;
	}
	const mtimeMs = Math.floor(st.mtimeMs);
	const birth = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
	const createdAt = Math.floor(birth || st.mtimeMs);
	let meta: SessionMeta = {};
	let metaMtimeMs: number | undefined;
	let metaCtimeMs: number | undefined;
	let metaSize: number | undefined;
	let metaIno: number | undefined;
	if (hasMetaFile) {
		const metaPath = join(dir, `${id}.meta.json`);
		try {
			const mst = lstatSync(metaPath);
			if (!mst.isSymbolicLink() && mst.isFile() && mst.size <= MAX_LOCAL_META_BYTES) {
				metaMtimeMs = mst.mtimeMs;
				metaCtimeMs = mst.ctimeMs;
				metaSize = mst.size;
				metaIno = mst.ino;
				meta = loadSessionMetaFast(metaPath);
			}
		} catch {
			/* ignore */
		}
	}
	return {
		id,
		mtimeMs,
		ctimeMs: st.ctimeMs,
		size: st.size,
		ino: st.ino,
		createdAt: meta.createdAt ?? createdAt,
		seq: meta.seq,
		title: meta.title,
		closedAt: meta.closedAt,
		archivedAt: meta.archivedAt,
		hasMeta: hasMetaFile,
		metaMtimeMs,
		metaCtimeMs,
		metaSize,
		metaIno,
	};
}

function loadSessionsIndexFromDisk(dir: string): ProjectIndexState | undefined {
	const idxPath = join(dir, SESSIONS_INDEX_FILE);
	let st: Stats;
	try {
		st = lstatSync(idxPath);
	} catch {
		return undefined;
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SESSIONS_INDEX_BYTES) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(readFileSync(idxPath, "utf8")) as {
			v?: unknown;
			entries?: unknown;
		};
		if (!parsed || parsed.v !== SESSIONS_INDEX_VERSION || !Array.isArray(parsed.entries)) {
			return undefined;
		}
		const entries = new Map<string, IndexedSessionRecord>();
		for (const item of parsed.entries) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Partial<IndexedSessionRecord>;
			if (typeof rec.id !== "string" || !isValidSessionId(rec.id)) continue;
			if (typeof rec.mtimeMs !== "number" || !Number.isFinite(rec.mtimeMs)) continue;
			entries.set(rec.id, {
				id: rec.id,
				mtimeMs: rec.mtimeMs,
				ctimeMs: typeof rec.ctimeMs === "number" && Number.isFinite(rec.ctimeMs) ? rec.ctimeMs : undefined,
				size: nonNegInt(rec.size),
				ino: nonNegInt(rec.ino),
				createdAt: nonNegInt(rec.createdAt),
				seq: Number.isSafeInteger(rec.seq) && (rec.seq as number) > 0 ? rec.seq : undefined,
				title: typeof rec.title === "string" ? rec.title.slice(0, 80) : undefined,
				closedAt: nonNegInt(rec.closedAt),
				archivedAt: nonNegInt(rec.archivedAt),
				hasMeta: typeof rec.hasMeta === "boolean" ? rec.hasMeta : undefined,
				metaMtimeMs: typeof rec.metaMtimeMs === "number" && Number.isFinite(rec.metaMtimeMs) ? rec.metaMtimeMs : undefined,
				metaCtimeMs: typeof rec.metaCtimeMs === "number" && Number.isFinite(rec.metaCtimeMs) ? rec.metaCtimeMs : undefined,
				metaSize: nonNegInt(rec.metaSize),
				metaIno: nonNegInt(rec.metaIno),
				firstUserLine: typeof rec.firstUserLine === "string" ? rec.firstUserLine : undefined,
				firstUserLineMtimeMs: nonNegInt(rec.firstUserLineMtimeMs),
			});
		}
		return {
			dirMtimeMs: -1,
			dirCtimeMs: -1,
			indexFileMtimeMs: st.mtimeMs,
			checkedAt: Date.now(),
			entries,
		};
	} catch {
		return undefined;
	}
}

function writeSessionsIndexToDisk(dir: string, entries: Map<string, IndexedSessionRecord>): number {
	const idxPath = join(dir, SESSIONS_INDEX_FILE);
	const tmp = `${idxPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(
			tmp,
			JSON.stringify({ v: SESSIONS_INDEX_VERSION, entries: [...entries.values()] }),
			{ encoding: "utf8", mode: 0o600 },
		);
		renameSync(tmp, idxPath);
		chmodSync(idxPath, 0o600);
		return statSync(idxPath).mtimeMs;
	} catch {
		try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
		return 0;
	}
}

function onSessionCreatedOrUpdated(dir: string, id: string): void {
	const state = projectIndexCache.get(dir);
	const metaPath = join(dir, `${id}.meta.json`);
	const hasMeta = existsSync(metaPath);
	if (state) {
		const updated = readSessionRecordFromDisk(dir, id, hasMeta);
		if (updated) {
			const prev = state.entries.get(id);
			if (prev && prev.firstUserLine !== undefined && prev.firstUserLineMtimeMs === updated.mtimeMs) {
				updated.firstUserLine = prev.firstUserLine;
				updated.firstUserLineMtimeMs = prev.firstUserLineMtimeMs;
			}
			state.entries.set(id, updated);
			state.sortedRecent = undefined;
		}
		if (state.entries.size > SMALL_PROJECT_LIVE_THRESHOLD) {
			state.indexFileMtimeMs = writeSessionsIndexToDisk(dir, state.entries);
		}
		try {
			const ds = statSync(dir);
			state.dirMtimeMs = ds.mtimeMs;
			state.dirCtimeMs = ds.ctimeMs;
			state.checkedAt = Date.now();
		} catch { /* ignore */ }
		return;
	}
	if (existsSync(join(dir, SESSIONS_INDEX_FILE))) {
		const disk = loadSessionsIndexFromDisk(dir);
		if (disk) {
			const updated = readSessionRecordFromDisk(dir, id, hasMeta);
			if (updated) disk.entries.set(id, updated);
			if (disk.entries.size > SMALL_PROJECT_LIVE_THRESHOLD) {
				disk.indexFileMtimeMs = writeSessionsIndexToDisk(dir, disk.entries);
			}
			try {
				const ds = statSync(dir);
				disk.dirMtimeMs = ds.mtimeMs;
				disk.dirCtimeMs = ds.ctimeMs;
				disk.checkedAt = Date.now();
			} catch { /* ignore */ }
			setProjectIndexCache(dir, disk);
		}
	}
}

function onSessionCreatedOrUpdatedPath(filePath: string): void {
	const dir = dirname(filePath);
	const name = filePath.slice(dir.length + 1);
	if (!name.endsWith(".jsonl")) return;
	const id = name.slice(0, -".jsonl".length);
	if (!isValidSessionId(id)) return;
	onSessionCreatedOrUpdated(dir, id);
}

function onSessionAppended(filePath: string): void {
	const dir = dirname(filePath);
	const state = projectIndexCache.get(dir);
	if (!state) return;
	const name = filePath.slice(dir.length + 1);
	if (!name.endsWith(".jsonl")) return;
	const id = name.slice(0, -".jsonl".length);
	const rec = state.entries.get(id);
	if (rec) {
		try {
			const st = statSync(filePath);
			rec.mtimeMs = Math.floor(st.mtimeMs);
			rec.ctimeMs = st.ctimeMs;
			rec.size = st.size;
			rec.ino = st.ino;
		} catch {
			rec.mtimeMs = Date.now();
		}
		state.sortedRecent = undefined;
	}
}

function onSessionDeleted(dir: string, id: string): void {
	const state = projectIndexCache.get(dir);
	if (state) {
		state.entries.delete(id);
		state.sortedRecent = undefined;
		if (state.entries.size > SMALL_PROJECT_LIVE_THRESHOLD) {
			state.indexFileMtimeMs = writeSessionsIndexToDisk(dir, state.entries);
		} else {
			try { rmSync(join(dir, SESSIONS_INDEX_FILE), { force: true }); } catch { /* ignore */ }
		}
		try {
			const ds = statSync(dir);
			state.dirMtimeMs = ds.mtimeMs;
			state.dirCtimeMs = ds.ctimeMs;
			state.checkedAt = Date.now();
		} catch { /* ignore */ }
		return;
	}
	if (existsSync(join(dir, SESSIONS_INDEX_FILE))) {
		const disk = loadSessionsIndexFromDisk(dir);
		if (disk) {
			disk.entries.delete(id);
			if (disk.entries.size > SMALL_PROJECT_LIVE_THRESHOLD) {
				disk.indexFileMtimeMs = writeSessionsIndexToDisk(dir, disk.entries);
			} else {
				try { rmSync(join(dir, SESSIONS_INDEX_FILE), { force: true }); } catch { /* ignore */ }
			}
			try {
				const ds = statSync(dir);
				disk.dirMtimeMs = ds.mtimeMs;
				disk.dirCtimeMs = ds.ctimeMs;
				disk.checkedAt = Date.now();
			} catch { /* ignore */ }
			setProjectIndexCache(dir, disk);
		}
	}
}

/**
 * O(1) single-session entry lookup by id, avoiding scanning the entire project directory.
 */
export function getSessionEntry(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
	options: { includeArchived?: boolean; includeFirstUserLine?: boolean } = {},
): SessionListEntry | undefined {
	if (!isValidSessionId(id)) return undefined;
	const dir = projectDir(cwd, home);
	const filePath = join(dir, `${id}.jsonl`);
	let st: Stats;
	try {
		st = statSync(filePath);
	} catch {
		return undefined;
	}
	const mtimeMs = Math.floor(st.mtimeMs);
	const birth = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
	const createdAt = Math.floor(birth || st.mtimeMs);
	const metaPath = join(dir, `${id}.meta.json`);
	const meta = loadSessionMetaByPath(metaPath);
	if (!options.includeArchived && meta.archivedAt !== undefined) return undefined;
	return {
		id,
		path: filePath,
		mtimeMs,
		createdAt: meta.createdAt ?? createdAt,
		firstUserLine: options.includeFirstUserLine ? readFirstUserLine(filePath) : undefined,
		seq: meta.seq,
		title: meta.title,
		closedAt: meta.closedAt,
		archivedAt: meta.archivedAt,
	};
}

function buildFullProjectEntries(dir: string): Map<string, IndexedSessionRecord> {
	const dirEntries = readdirSync(dir);
	const files: string[] = [];
	const metaFiles = new Set<string>();
	for (const name of dirEntries) {
		if (name.endsWith(".jsonl")) files.push(name);
		else if (name.endsWith(".meta.json")) metaFiles.add(name);
	}
	const entries = new Map<string, IndexedSessionRecord>();
	for (const file of files) {
		const id = file.slice(0, -".jsonl".length);
		if (!isValidSessionId(id)) continue;
		const rec = readSessionRecordFromDisk(dir, id, metaFiles.has(`${id}.meta.json`));
		if (rec) entries.set(id, rec);
	}
	return entries;
}

function compareRecentRecords(a: IndexedSessionRecord, b: IndexedSessionRecord): number {
	const aKey = a.closedAt ?? a.mtimeMs;
	const bKey = b.closedAt ?? b.mtimeMs;
	if (bKey !== aKey) return bKey - aKey;
	return (b.seq ?? 0) - (a.seq ?? 0);
}

function loadOrReconcileProjectEntries(
	dir: string,
	dirMtimeMs: number,
	dirCtimeMs: number,
	refreshAllStats: boolean,
): { entries: Map<string, IndexedSessionRecord>; state?: ProjectIndexState } {
	const mem = projectIndexCache.get(dir);
	if (
		!refreshAllStats &&
		mem &&
		mem.entries.size > SMALL_PROJECT_LIVE_THRESHOLD &&
		mem.dirMtimeMs === dirMtimeMs &&
		mem.dirCtimeMs === dirCtimeMs
	) {
		return { entries: mem.entries, state: mem };
	}

	const disk = !mem ? loadSessionsIndexFromDisk(dir) : undefined;
	const base = mem ?? disk;

	if (base && base.entries.size > SMALL_PROJECT_LIVE_THRESHOLD) {
		const dirEntries = readdirSync(dir);
		const currentIds = new Set<string>();
		const metaIds = new Set<string>();
		for (const name of dirEntries) {
			if (name.endsWith(".jsonl")) {
				const id = name.slice(0, -".jsonl".length);
				if (isValidSessionId(id)) currentIds.add(id);
			} else if (name.endsWith(".meta.json")) {
				const id = name.slice(0, -".meta.json".length);
				if (isValidSessionId(id)) metaIds.add(id);
			}
		}

		let added = 0;
		let removed = 0;
		let updated = false;
		for (const id of base.entries.keys()) {
			if (!currentIds.has(id)) {
				base.entries.delete(id);
				removed++;
			}
		}
		for (const id of currentIds) {
			if (!base.entries.has(id)) {
				const rec = readSessionRecordFromDisk(dir, id, metaIds.has(id));
				if (rec) base.entries.set(id, rec);
				added++;
			}
		}

		const externalDirChange = disk
			? dirMtimeMs > disk.indexFileMtimeMs + 5
			: dirMtimeMs !== base.dirMtimeMs || dirCtimeMs !== base.dirCtimeMs;

		if (externalDirChange || refreshAllStats) {
			for (const [id, rec] of base.entries) {
				try {
					const st = statSync(join(dir, `${id}.jsonl`));
					const m = Math.floor(st.mtimeMs);
					if (
						rec.mtimeMs !== m ||
						rec.ctimeMs !== st.ctimeMs ||
						rec.size !== st.size ||
						rec.ino !== st.ino
					) {
						rec.mtimeMs = m;
						rec.ctimeMs = st.ctimeMs;
						rec.size = st.size;
						rec.ino = st.ino;
						updated = true;
					}
				} catch {
					/* ignore */
				}
				const hasMeta = metaIds.has(id);
				if (hasMeta) {
					const metaPath = join(dir, `${id}.meta.json`);
					try {
						const mst = lstatSync(metaPath);
						if (!mst.isSymbolicLink() && mst.isFile() && mst.size <= MAX_LOCAL_META_BYTES) {
							if (
								!rec.hasMeta ||
								rec.metaMtimeMs !== mst.mtimeMs ||
								rec.metaCtimeMs !== mst.ctimeMs ||
								rec.metaSize !== mst.size ||
								rec.metaIno !== mst.ino
							) {
								const meta = loadSessionMetaFast(metaPath);
								rec.seq = meta.seq;
								rec.title = meta.title;
								rec.closedAt = meta.closedAt;
								rec.archivedAt = meta.archivedAt;
								if (meta.createdAt !== undefined) rec.createdAt = meta.createdAt;
								rec.hasMeta = true;
								rec.metaMtimeMs = mst.mtimeMs;
								rec.metaCtimeMs = mst.ctimeMs;
								rec.metaSize = mst.size;
								rec.metaIno = mst.ino;
								updated = true;
							}
						}
					} catch {
						/* ignore */
					}
				} else if (rec.hasMeta) {
					rec.seq = undefined;
					rec.title = undefined;
					rec.closedAt = undefined;
					rec.archivedAt = undefined;
					rec.hasMeta = false;
					rec.metaMtimeMs = undefined;
					rec.metaCtimeMs = undefined;
					rec.metaSize = undefined;
					rec.metaIno = undefined;
					updated = true;
				}
			}
		}

		let indexFileMtimeMs = base.indexFileMtimeMs;
		const dirty = added > 0 || removed > 0 || updated || externalDirChange;
		if (dirty && base.entries.size > SMALL_PROJECT_LIVE_THRESHOLD) {
			indexFileMtimeMs = writeSessionsIndexToDisk(dir, base.entries);
		}
		let finalDirMtime = dirMtimeMs;
		let finalDirCtime = dirCtimeMs;
		try {
			const ds = statSync(dir);
			finalDirMtime = ds.mtimeMs;
			finalDirCtime = ds.ctimeMs;
		} catch { /* ignore */ }
		const nextState: ProjectIndexState = {
			dirMtimeMs: finalDirMtime,
			dirCtimeMs: finalDirCtime,
			indexFileMtimeMs,
			checkedAt: Date.now(),
			entries: base.entries,
			sortedRecent: dirty ? undefined : base.sortedRecent,
		};
		setProjectIndexCache(dir, nextState);
		return { entries: base.entries, state: nextState };
	}

	// Small directory (<= 128) or cold unindexed directory: full live scan.
	const entries = buildFullProjectEntries(dir);
	if (entries.size > SMALL_PROJECT_LIVE_THRESHOLD) {
		const indexFileMtimeMs = writeSessionsIndexToDisk(dir, entries);
		let finalDirMtime = dirMtimeMs;
		let finalDirCtime = dirCtimeMs;
		try {
			const ds = statSync(dir);
			finalDirMtime = ds.mtimeMs;
			finalDirCtime = ds.ctimeMs;
		} catch { /* ignore */ }
		const nextState: ProjectIndexState = {
			dirMtimeMs: finalDirMtime,
			dirCtimeMs: finalDirCtime,
			indexFileMtimeMs,
			checkedAt: Date.now(),
			entries,
		};
		setProjectIndexCache(dir, nextState);
		return { entries, state: nextState };
	}
	return { entries };
}

/**
 * List sessions for a cwd, ordered by recent activity unless sequence order is requested.
 * Transcript prefixes are read only for entries retained by the optional limit.
 */
export function listSessions(
	cwd: string,
	home: string = runtimeHome(),
	options: ListSessionsOptions = {},
): SessionListEntry[] {
	const dir = projectDir(cwd, home);
	let dirStat: Stats;
	try {
		dirStat = statSync(dir);
	} catch {
		return [];
	}

	const countHint =
		options.limit === undefined || !Number.isFinite(options.limit)
			? Number.POSITIVE_INFINITY
			: Math.max(0, Math.floor(options.limit));
	if (countHint === 0) return [];

	const refreshAllStats = countHint > 32;
	let loaded: { entries: Map<string, IndexedSessionRecord>; state?: ProjectIndexState };
	try {
		loaded = loadOrReconcileProjectEntries(dir, dirStat.mtimeMs, dirStat.ctimeMs, refreshAllStats);
	} catch {
		return [];
	}
	const { entries: records, state } = loaded;

	const count = Math.min(records.size, countHint);
	if (count === 0) return [];

	const sortEntries = (list: SessionListEntry[]) => {
		list.sort((a, b) => {
			if (options.order === "sequence") {
				const seqDiff = (b.seq ?? 0) - (a.seq ?? 0);
				if (seqDiff !== 0) return seqDiff;
			}
			// closedAt is authoritative when written; otherwise fall back to the
			// last write time so sessions that died without a close record (crash,
			// SIGKILL, terminal close) still rank by recency instead of sinking
			// below stale-but-tidy sessions.
			const aKey = a.closedAt ?? a.mtimeMs ?? 0;
			const bKey = b.closedAt ?? b.mtimeMs ?? 0;
			if (bKey !== aKey) return bKey - aKey;
			return (b.seq ?? 0) - (a.seq ?? 0);
		});
	};

	let selected: SessionListEntry[];
	if (state && options.order !== "sequence" && count < records.size) {
		if (!state.sortedRecent) {
			state.sortedRecent = [...records.values()].sort(compareRecentRecords);
		}
		selected = [];
		for (const rec of state.sortedRecent) {
			if (!options.includeArchived && rec.archivedAt !== undefined) continue;
			selected.push({
				id: rec.id,
				path: join(dir, `${rec.id}.jsonl`),
				mtimeMs: rec.mtimeMs,
				createdAt: rec.createdAt,
				firstUserLine: undefined,
				seq: rec.seq,
				title: rec.title,
				closedAt: rec.closedAt,
				archivedAt: rec.archivedAt,
			});
			if (selected.length >= count) break;
		}
	} else {
		const entries: SessionListEntry[] = [];
		for (const rec of records.values()) {
			if (!options.includeArchived && rec.archivedAt !== undefined) continue;
			entries.push({
				id: rec.id,
				path: join(dir, `${rec.id}.jsonl`),
				mtimeMs: rec.mtimeMs,
				createdAt: rec.createdAt,
				firstUserLine: undefined,
				seq: rec.seq,
				title: rec.title,
				closedAt: rec.closedAt,
				archivedAt: rec.archivedAt,
			});
		}
		sortEntries(entries);
		selected = entries.slice(0, count);
	}

	// For large indexed directories, refresh live (ino, ctimeMs, mtimeMs, size)
	// on the selected top rows so recent appends or in-place touches remain
	// exact without statting all 2,000+ files.
	if (records.size > SMALL_PROJECT_LIVE_THRESHOLD && selected.length > 0 && selected.length <= 32) {
		let entryChanged = false;
		for (const entry of selected) {
			const rec = records.get(entry.id);
			try {
				const st = statSync(entry.path);
				const m = Math.floor(st.mtimeMs);
				if (
					!rec ||
					m !== entry.mtimeMs ||
					rec.ctimeMs !== st.ctimeMs ||
					rec.size !== st.size ||
					rec.ino !== st.ino
				) {
					entry.mtimeMs = m;
					if (rec) {
						rec.mtimeMs = m;
						rec.ctimeMs = st.ctimeMs;
						rec.size = st.size;
						rec.ino = st.ino;
						rec.firstUserLine = undefined;
						rec.firstUserLineMtimeMs = undefined;
					}
					entryChanged = true;
				}
			} catch { /* ignore */ }
			if (rec?.hasMeta) {
				const metaPath = join(dir, `${entry.id}.meta.json`);
				try {
					const mst = lstatSync(metaPath);
					if (
						!mst.isSymbolicLink() &&
						mst.isFile() &&
						mst.size <= MAX_LOCAL_META_BYTES &&
						(rec.metaMtimeMs !== mst.mtimeMs ||
							rec.metaCtimeMs !== mst.ctimeMs ||
							rec.metaSize !== mst.size ||
							rec.metaIno !== mst.ino)
					) {
						const meta = loadSessionMetaFast(metaPath);
						entry.seq = meta.seq;
						entry.title = meta.title;
						entry.closedAt = meta.closedAt;
						entry.archivedAt = meta.archivedAt;
						if (meta.createdAt !== undefined) entry.createdAt = meta.createdAt;
						rec.seq = meta.seq;
						rec.title = meta.title;
						rec.closedAt = meta.closedAt;
						rec.archivedAt = meta.archivedAt;
						if (meta.createdAt !== undefined) rec.createdAt = meta.createdAt;
						rec.metaMtimeMs = mst.mtimeMs;
						rec.metaCtimeMs = mst.ctimeMs;
						rec.metaSize = mst.size;
						rec.metaIno = mst.ino;
						entryChanged = true;
					}
				} catch { /* ignore */ }
			}
		}
		if (entryChanged) {
			if (state) state.sortedRecent = undefined;
			sortEntries(selected);
		}
	}

	if (options.includeFirstUserLine === false) return selected;

	// Transcript prefixes are the expensive part of listing. Read them only
	// after sorting and limiting, so callers displaying a few recent sessions
	// do not synchronously scan the entire project history.
	for (const entry of selected) {
		const rec = records.get(entry.id);
		if (rec && rec.firstUserLine !== undefined && rec.firstUserLineMtimeMs === entry.mtimeMs) {
			entry.firstUserLine = rec.firstUserLine;
		} else {
			const line = readFirstUserLine(entry.path);
			entry.firstUserLine = line;
			if (rec && line !== undefined) {
				rec.firstUserLine = line;
				rec.firstUserLineMtimeMs = entry.mtimeMs;
			}
		}
	}
	return selected;
}

// ---------------------------------------------------------------------------
// Sparse transcript offset index & bounded readSessionHistoryPage
// ---------------------------------------------------------------------------

const TRANSCRIPT_CHECKPOINT_STRIDE = 64;
const MAX_TRANSCRIPT_INDEX_CACHE = 64;
const TRANSCRIPT_SIDECAR_MIN_BYTES = 1024 * 1024;
const MAX_TRANSCRIPT_SIDECAR_BYTES = 8 * 1024 * 1024;
const TRANSCRIPT_SCAN_CHUNK_BYTES = 256 * 1024;

interface TranscriptIndex {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	total: number;
	checkpoints: number[];
	lastCompleteOffset: number;
}

const transcriptIndexCache = new Map<string, TranscriptIndex>();

function setTranscriptIndexCache(path: string, idx: TranscriptIndex): void {
	if (transcriptIndexCache.has(path)) transcriptIndexCache.delete(path);
	else if (transcriptIndexCache.size >= MAX_TRANSCRIPT_INDEX_CACHE) {
		const oldest = transcriptIndexCache.keys().next().value;
		if (oldest !== undefined) transcriptIndexCache.delete(oldest);
	}
	transcriptIndexCache.set(path, idx);
}

function invalidateTranscriptIndex(path: string): void {
	transcriptIndexCache.delete(path);
	try { rmSync(`${path}.idx`, { force: true }); } catch { /* ignore */ }
}

function loadTranscriptSidecar(path: string): TranscriptIndex | undefined {
	const idxPath = `${path}.idx`;
	let st: Stats;
	try {
		st = lstatSync(idxPath);
	} catch {
		return undefined;
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TRANSCRIPT_SIDECAR_BYTES) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(readFileSync(idxPath, "utf8")) as {
			v?: unknown;
			stride?: unknown;
			ino?: unknown;
			size?: unknown;
			mtimeMs?: unknown;
			ctimeMs?: unknown;
			total?: unknown;
			checkpoints?: unknown;
			lastCompleteOffset?: unknown;
		};
		if (
			!parsed ||
			parsed.v !== 1 ||
			parsed.stride !== TRANSCRIPT_CHECKPOINT_STRIDE ||
			typeof parsed.ino !== "number" ||
			typeof parsed.size !== "number" ||
			typeof parsed.mtimeMs !== "number" ||
			typeof parsed.ctimeMs !== "number" ||
			typeof parsed.total !== "number" ||
			typeof parsed.lastCompleteOffset !== "number" ||
			!Array.isArray(parsed.checkpoints)
		) {
			return undefined;
		}
		if (
			!Number.isSafeInteger(parsed.total) ||
			parsed.total < 0 ||
			!Number.isSafeInteger(parsed.lastCompleteOffset) ||
			parsed.lastCompleteOffset < 0
		) {
			return undefined;
		}
		const checkpoints: number[] = [];
		for (const cp of parsed.checkpoints) {
			if (typeof cp !== "number" || !Number.isSafeInteger(cp) || cp < 0) return undefined;
			checkpoints.push(cp);
		}
		return {
			ino: parsed.ino,
			size: parsed.size,
			mtimeMs: parsed.mtimeMs,
			ctimeMs: parsed.ctimeMs,
			total: parsed.total,
			checkpoints,
			lastCompleteOffset: parsed.lastCompleteOffset,
		};
	} catch {
		return undefined;
	}
}

function saveTranscriptSidecar(path: string, idx: TranscriptIndex): void {
	const idxPath = `${path}.idx`;
	const tmp = `${idxPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(
			tmp,
			JSON.stringify({ v: 1, stride: TRANSCRIPT_CHECKPOINT_STRIDE, ...idx }),
			{ encoding: "utf8", mode: 0o600 },
		);
		renameSync(tmp, idxPath);
		chmodSync(idxPath, 0o600);
	} catch {
		try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
	}
}

function isValidPersistedLine(buf: Buffer): boolean {
	if (buf.length > SESSION_TAIL_MAX_LINE_BYTES) return false;
	return persistedMessageFromLine(buf) !== undefined;
}

function scanTranscriptIndexFrom(
	path: string,
	st: Stats,
	base?: TranscriptIndex,
): TranscriptIndex {
	const fd = openSync(path, "r");
	const checkpoints = base ? [...base.checkpoints] : [];
	let count = base ? base.total : 0;
	const startByte = base ? base.lastCompleteOffset : 0;
	let lastCompleteOffset = startByte;
	const chunkBuf = Buffer.allocUnsafe(TRANSCRIPT_SCAN_CHUNK_BYTES);
	let remainder = Buffer.alloc(0);
	let filePos = startByte;
	let lineStartByte = startByte;

	try {
		while (filePos < st.size) {
			const toRead = Math.min(chunkBuf.length, st.size - filePos);
			const n = readSync(fd, chunkBuf, 0, toRead, filePos);
			if (n <= 0) break;
			const slice = chunkBuf.subarray(0, n);
			const buf = remainder.length > 0 ? Buffer.concat([remainder, slice]) : slice;
			let pos = 0;
			while (true) {
				const nl = buf.indexOf(0x0a, pos);
				if (nl === -1) break;
				const lineBuf = buf.subarray(pos, nl);
				if (isValidPersistedLine(lineBuf)) {
					if (count % TRANSCRIPT_CHECKPOINT_STRIDE === 0) {
						checkpoints.push(lineStartByte);
					}
					count++;
				}
				const lineLenWithNl = nl - pos + 1;
				lineStartByte += lineLenWithNl;
				lastCompleteOffset = lineStartByte;
				pos = nl + 1;
			}
			const remLen = buf.length - pos;
			if (remLen > SESSION_TAIL_MAX_LINE_BYTES) {
				remainder = Buffer.alloc(0);
				lineStartByte += remLen;
			} else {
				remainder = remLen > 0 ? Buffer.from(buf.subarray(pos)) : Buffer.alloc(0);
			}
			filePos += n;
		}
		// Trailing final line without newline
		if (remainder.length > 0 && isValidPersistedLine(remainder)) {
			if (count % TRANSCRIPT_CHECKPOINT_STRIDE === 0) {
				checkpoints.push(lineStartByte);
			}
			count++;
			// Advance the resume point past this line so an incremental scan after
			// the newline (or a later append) does not count it a second time.
			lastCompleteOffset = lineStartByte + remainder.length;
		}
	} finally {
		closeSync(fd);
	}

	return {
		ino: st.ino,
		size: st.size,
		mtimeMs: st.mtimeMs,
		ctimeMs: st.ctimeMs,
		total: count,
		checkpoints,
		lastCompleteOffset,
	};
}

function getOrBuildTranscriptIndex(path: string, st: Stats): TranscriptIndex {
	let base = transcriptIndexCache.get(path);
	if (base && base.ino === st.ino && base.size === st.size && base.mtimeMs === st.mtimeMs && base.ctimeMs === st.ctimeMs) {
		return base;
	}
	if (!base && st.size >= TRANSCRIPT_SIDECAR_MIN_BYTES) {
		base = loadTranscriptSidecar(path);
		if (base && base.ino === st.ino && base.size === st.size && base.mtimeMs === st.mtimeMs && base.ctimeMs === st.ctimeMs) {
			setTranscriptIndexCache(path, base);
			return base;
		}
	}
	const canIncremental =
		base !== undefined &&
		base.ino === st.ino &&
		st.size > base.size &&
		st.mtimeMs >= base.mtimeMs;
	const idx = scanTranscriptIndexFrom(path, st, canIncremental ? base : undefined);
	setTranscriptIndexCache(path, idx);
	if (st.size >= TRANSCRIPT_SIDECAR_MIN_BYTES) {
		saveTranscriptSidecar(path, idx);
	}
	return idx;
}

function readTranscriptRange(
	path: string,
	startOffset: number,
	startMessageIndex: number,
	sliceStart: number,
	sliceEnd: number,
): PersistedMessage[] {
	const messages: PersistedMessage[] = [];
	const fd = openSync(path, "r");
	const chunkBuf = Buffer.allocUnsafe(SESSION_TAIL_CHUNK_BYTES);
	let filePos = startOffset;
	let remainder = Buffer.alloc(0);
	let msgIdx = startMessageIndex;
	try {
		while (msgIdx < sliceEnd) {
			const n = readSync(fd, chunkBuf, 0, chunkBuf.length, filePos);
			if (n <= 0) break;
			filePos += n;
			const slice = chunkBuf.subarray(0, n);
			const buf = remainder.length > 0 ? Buffer.concat([remainder, slice]) : slice;
			let pos = 0;
			while (msgIdx < sliceEnd) {
				const nl = buf.indexOf(0x0a, pos);
				if (nl === -1) break;
				const lineBuf = buf.subarray(pos, nl);
				const parsed = lineBuf.length <= SESSION_TAIL_MAX_LINE_BYTES
					? persistedMessageFromLine(lineBuf)
					: undefined;
				if (parsed) {
					if (msgIdx >= sliceStart) messages.push(parsed);
					msgIdx++;
				}
				pos = nl + 1;
			}
			remainder = pos < buf.length ? Buffer.from(buf.subarray(pos)) : Buffer.alloc(0);
		}
		if (msgIdx < sliceEnd && remainder.length > 0 && remainder.length <= SESSION_TAIL_MAX_LINE_BYTES) {
			const parsed = persistedMessageFromLine(remainder);
			if (parsed) {
				if (msgIdx >= sliceStart) messages.push(parsed);
				msgIdx++;
			}
		}
	} finally {
		closeSync(fd);
	}
	return messages;
}

/**
 * Bounded chronological transcript paging without loading or JSON.parsing the
 * entire file. Uses reverse tail chunk scanning for initial tail pages and a
 * sparse byte-offset checkpoint index for older pages (`beforeIndex`).
 */
export function readSessionHistoryPage(
	id: string,
	cwd: string,
	home: string = runtimeHome(),
	pageSize: number,
	beforeIndex: number = Number.POSITIVE_INFINITY,
): { messages: PersistedMessage[]; hasOlder: boolean; startIndex: number } {
	if (!isValidSessionId(id)) {
		return { messages: [], hasOlder: false, startIndex: 0 };
	}
	const path = resolveSessionPath(cwd, id, home);
	let st: Stats;
	try {
		st = statSync(path);
	} catch {
		return { messages: [], hasOlder: false, startIndex: 0 };
	}

	const size = Number.isFinite(pageSize) ? Math.max(0, Math.floor(pageSize)) : Number.POSITIVE_INFINITY;

	if (!Number.isFinite(beforeIndex)) {
		if (!Number.isFinite(size)) {
			const all = readSession(id, cwd, home);
			return { messages: all, hasOlder: false, startIndex: 0 };
		}
		if (size === 0) {
			const tail = readSessionTail(path, 1);
			if (tail.length === 0) return { messages: [], hasOlder: false, startIndex: 0 };
			const idx = getOrBuildTranscriptIndex(path, st);
			return { messages: [], hasOlder: idx.total > 0, startIndex: idx.total };
		}
		const tail = readSessionTail(path, size + 1);
		if (tail.length <= size) {
			return { messages: tail, hasOlder: false, startIndex: 0 };
		}
		const messages = tail.slice(-size);
		const idx = getOrBuildTranscriptIndex(path, st);
		const start = Math.max(0, idx.total - messages.length);
		return {
			messages,
			hasOlder: start > 0,
			startIndex: start,
		};
	}

	const endGoal = Math.max(0, Math.floor(beforeIndex));
	if (endGoal === 0) {
		return { messages: [], hasOlder: false, startIndex: 0 };
	}

	// Fast small-prefix read when caller asks for an early page on an unindexed file.
	if (endGoal <= 256 && !transcriptIndexCache.has(path)) {
		const prefix = readTranscriptRange(path, 0, 0, 0, endGoal);
		const end = prefix.length;
		const start = Number.isFinite(size) ? Math.max(0, end - size) : 0;
		return {
			messages: prefix.slice(start, end),
			hasOlder: start > 0,
			startIndex: start,
		};
	}

	const idx = getOrBuildTranscriptIndex(path, st);
	const end = Math.min(idx.total, endGoal);
	const start = Number.isFinite(size) ? Math.max(0, end - size) : 0;
	if (start >= end) {
		return { messages: [], hasOlder: start > 0, startIndex: start };
	}
	const cpIdx = Math.floor(start / TRANSCRIPT_CHECKPOINT_STRIDE);
	const seekOffset = idx.checkpoints[cpIdx] ?? 0;
	const startMsgIdx = cpIdx * TRANSCRIPT_CHECKPOINT_STRIDE;
	const messages = readTranscriptRange(path, seekOffset, startMsgIdx, start, end);
	return {
		messages,
		hasOlder: start > 0,
		startIndex: start,
	};
}

/**
 * Raw JSON of the first user message in a transcript, or undefined when the
 * file is unreadable or holds no user turn yet. Callers that list the whole
 * project history read this per row off the render path.
 */
export function readFirstUserLine(path: string): string | undefined {
	try {
		const raw = readPrefix(path, 64 * 1024);
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let obj: unknown;
			try {
				obj = JSON.parse(trimmed);
			} catch {
				continue;
			}
			if (
				obj !== null &&
				typeof obj === "object" &&
				(obj as { type?: string }).type === "user"
			) {
				return trimmed;
			}
		}
	} catch {
		// unreadable, treat as no preview
	}
	return undefined;
}

/** One project directory under ~/.svelka/projects, decoded back to its cwd. */
export interface RecentProject {
	cwd: string;
	mtimeMs: number;
}

/**
 * List distinct project cwds that have session history, most recently
 * active first. Scratch/tmp cwds (/tmp, /private/tmp) are excluded, they
 * are agent scratchpads, not projects a user would want to resume.
 */
function isTemporaryProjectCwd(cwd: string): boolean {
	return (
		cwd.startsWith("/tmp") ||
		cwd.startsWith("/private/tmp") ||
		cwd.startsWith("/var/folders/") ||
		cwd.startsWith("/private/var/folders/") ||
		cwd.includes("-svelka-best-of-n-") ||
		cwd.includes("/.nakata/worktrees/") ||
		cwd.includes("/.nakata/peer-worktrees/")
	) && !cwd.includes("/.nakata/rsi-worktrees/");
}

export interface ListRecentProjectsOptions {
	/** Skip scanning this workspace cwd (e.g. current cwd already shown in local tab). */
	excludeCwd?: string;
}

export function listRecentProjects(
	home: string = runtimeHome(),
	limit = 5,
	options: ListRecentProjectsOptions = {},
): RecentProject[] {
	const base = join(home, ".svelka", "projects");
	let dirs: string[];
	try {
		dirs = readdirSync(base, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? [entry.name] : [],
		);
	} catch {
		return [];
	}

	const excludedCwd = options.excludeCwd ? canonicalSessionCwd(options.excludeCwd) : undefined;

	// Pre-filter decoded paths and rank by directory mtime first so hosts with
	// tens of thousands of historical temp test dirs never stall /resume.
	const candidates: Array<{ cwd: string; dir: string; dirMtimeMs: number }> = [];
	for (const encoded of dirs) {
		let cwd: string;
		try {
			cwd = decodeCwd(encoded);
		} catch {
			continue;
		}
		if (isTemporaryProjectCwd(cwd)) continue;
		if (excludedCwd && (cwd === excludedCwd || cwd === options.excludeCwd)) continue;
		const dir = join(base, encoded);
		try {
			const st = statSync(dir);
			candidates.push({ cwd, dir, dirMtimeMs: st.mtimeMs });
		} catch {
			continue;
		}
	}
	candidates.sort((a, b) => b.dirMtimeMs - a.dirMtimeMs);

	const scanCap = Math.max(limit * 4, 40);
	const LARGE_DIR_ENTRY_THRESHOLD = 200;
	const entries: RecentProject[] = [];
	for (const c of candidates.slice(0, scanCap)) {
		let mtimeMs = 0;
		try {
			const names = readdirSync(c.dir);
			if (names.length > LARGE_DIR_ENTRY_THRESHOLD) {
				// Avoid statSync() on thousands of files just to rank recent workspaces.
				if (names.some((f) => f.endsWith(".jsonl"))) {
					mtimeMs = c.dirMtimeMs;
				}
			} else {
				for (const f of names) {
					if (!f.endsWith(".jsonl")) continue;
					const m = statSync(join(c.dir, f)).mtimeMs;
					if (m > mtimeMs) mtimeMs = m;
				}
			}
		} catch {
			continue;
		}
		if (mtimeMs === 0) continue;
		entries.push({ cwd: c.cwd, mtimeMs });
	}

	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return entries.slice(0, limit);
}

/**
 * Asynchronously prune stale temporary project directories (/tmp, /var/folders,
 * best-of-n scratchpads) under `<home>/.svelka/projects` without blocking the
 * event loop. Never deletes real workspace directories or active recent scratch dirs.
 */
export async function pruneTemporaryProjectDirs(
	home: string = runtimeHome(),
	opts: { maxAgeMs?: number; maxDelete?: number } = {},
): Promise<{ scanned: number; deleted: number }> {
	const { readdir, stat, rm } = await import("node:fs/promises");
	const base = join(home, ".svelka", "projects");
	const maxAgeMs = opts.maxAgeMs ?? 24 * 60 * 60 * 1000;
	const maxDelete = opts.maxDelete ?? 500;
	const cutoff = Date.now() - maxAgeMs;
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(base, { withFileTypes: true });
	} catch {
		return { scanned: 0, deleted: 0 };
	}
	let scanned = 0;
	let deleted = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		scanned++;
		let cwd: string;
		try {
			cwd = decodeCwd(entry.name);
		} catch {
			continue;
		}
		if (!isTemporaryProjectCwd(cwd)) continue;
		const full = join(base, entry.name);
		try {
			const st = await stat(full);
			if (st.mtimeMs >= cutoff) continue;
			await rm(full, { recursive: true, force: true });
			deleted++;
			if (deleted >= maxDelete) break;
		} catch {
			// ignore raced or unreadable entries
		}
	}
	return { scanned, deleted };
}
