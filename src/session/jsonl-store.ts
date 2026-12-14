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
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { open as openFile, readFile } from "node:fs/promises";
import { runtimeHome } from "../profile/runtime.ts";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ConversationMessage } from "../types/core.ts";
import type {
	ListSessionsOptions,
	PersistedMessage,
	SessionHandle,
	SessionListEntry,
} from "./types.ts";
import { sanitizeToolPairing } from "../provider/message-sanitize.ts";
import { allocateAndSaveSessionSeq, loadSessionMetaByPath, saveSessionMeta } from "./meta.ts";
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
	try {
		statSync(resolveSessionPath(cwd, id, home));
	} catch {
		return false;
	}
	saveSessionMeta(cwd, id, { archivedAt: archived ? Date.now() : undefined }, home);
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
	return true;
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
	let dirEntries: string[];
	try {
		dirEntries = readdirSync(dir);
	} catch {
		return [];
	}

	const files: string[] = [];
	const metaFiles = new Set<string>();
	for (const name of dirEntries) {
		if (name.endsWith(".jsonl")) files.push(name);
		else if (name.endsWith(".meta.json")) metaFiles.add(name);
	}

	const entries: SessionListEntry[] = [];
	for (const file of files) {
		const id = file.slice(0, -".jsonl".length);
		if (!isValidSessionId(id)) continue;
		const filePath = join(dir, file);
		let mtimeMs = 0;
		let createdAt: number | undefined;
		try {
			const stat = statSync(filePath);
			mtimeMs = Math.floor(stat.mtimeMs);
			const birth = Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
				? stat.birthtimeMs
				: stat.ctimeMs;
			createdAt = Math.floor(birth || stat.mtimeMs);
		} catch {
			continue;
		}
		const metaFile = `${id}.meta.json`;
		const meta = metaFiles.has(metaFile)
			? loadSessionMetaByPath(join(dir, metaFile))
			: {};
		entries.push({
			id,
			path: filePath,
			mtimeMs,
			createdAt: meta.createdAt ?? createdAt,
			firstUserLine: undefined,
			seq: meta.seq,
			title: meta.title,
			closedAt: meta.closedAt,
			archivedAt: meta.archivedAt,
		});
	}
	const visible = options.includeArchived ? entries : entries.filter((entry) => entry.archivedAt === undefined);

	// Sort by closedAt (if present) descending, then by mtimeMs descending.
	// closedAt is the wall-clock moment the session process exited; mtimeMs is
	// the last message write. A session that was open for hours then closed
	// recently must rank above a session that wrote its last message later
	// but closed earlier. When both have closedAt, the more recent closure
	// wins; tie (same-second closures) broken by seq (higher = newer session).
	visible.sort((a, b) => {
		if (options.order === "sequence") {
			const seqDiff = (b.seq ?? 0) - (a.seq ?? 0);
			if (seqDiff !== 0) return seqDiff;
		}
		const aKey = a.closedAt ?? a.mtimeMs;
		const bKey = b.closedAt ?? b.mtimeMs;
		if (bKey !== aKey) return bKey - aKey;
		// Same timestamp (or both missing closedAt): newer session (higher seq) first.
		return (b.seq ?? 0) - (a.seq ?? 0);
	});

	const count =
		options.limit === undefined || !Number.isFinite(options.limit)
		? visible.length
		: Math.max(0, Math.floor(options.limit));
	const selected = visible.slice(0, count);
	if (options.includeFirstUserLine === false) return selected;

	// Transcript prefixes are the expensive part of listing. Read them only
	// after sorting and limiting, so callers displaying a few recent sessions
	// do not synchronously scan the entire project history.
	for (const entry of selected) {
		entry.firstUserLine = readFirstUserLine(entry.path);
	}
	return selected;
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
	);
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
