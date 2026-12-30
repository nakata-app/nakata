// undo-log.ts — Svelka filesystem undo/rollback
//
// Records every file mutation the agent performs (Write/Edit/MultiEdit) so the
// user can roll back a bad change with /undo. Each entry stores the file's
// content BEFORE the mutation (or null if the file did not exist), so undo is a
// faithful restore — not a re-application of a diff.
//
// Storage: <cwd>/.svelka/undo/<sessionId>.jsonl. New records use a v2 SHA-256
// hash chain bound to the workspace + session. Legacy plain UndoEntry JSONL is
// readable for compatibility and is atomically migrated before it can be used
// by a mutating record/undo operation.

import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";

export interface UndoEntry {
	/** Monotonic sequence number within the current log (0-based). */
	seq: number;
	/** Absolute path of the mutated file. */
	path: string;
	/** Content before the mutation, or null if the file did not exist. */
	before: string | null;
	/** Content after the mutation (for display / redo). */
	after: string;
	/** ISO timestamp. */
	at: string;
	/** Which tool performed the mutation. */
	tool: string;
}

export interface UndoLog {
	/** Record a mutation. Returns the new entry. */
	record(entry: Omit<UndoEntry, "seq" | "at">): UndoEntry;
	/** List recorded entries, oldest first. Integrity failures throw. */
	list(): UndoEntry[];
	/** Undo the n-th most recent entry (default 1 = latest). */
	undo(nthMostRecent?: number): UndoEntry | null;
	/** Number of recorded entries. Integrity failures throw. */
	size(): number;
}

interface UndoFrameV2 {
	version: 2;
	prevHash: string;
	hash: string;
	entry: UndoEntry;
}

interface ParsedUndoLog {
	entries: UndoEntry[];
	format: "empty" | "legacy" | "v2";
	lastHash: string;
}

interface FileStatStamp {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}

interface CachedUndoState {
	format: "v2";
	count: number;
	lastHash: string;
	stat: FileStatStamp;
}

const MAX_UNDO_CACHE_ENTRIES = 256;
const undoStateCache = new Map<string, CachedUndoState>();

function statStamp(path: string): FileStatStamp | null {
	const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return null;
	return {
		dev: st.dev,
		ino: st.ino,
		size: st.size,
		mtimeNs: st.mtimeNs,
		ctimeNs: st.ctimeNs,
	};
}

function statMatches(a: FileStatStamp, b: FileStatStamp): boolean {
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs
	);
}

function cacheKeyFor(cwd: string, sessionId: string, logPath: string): string {
	return `${resolve(cwd)}\0${sessionId}\0${logPath}`;
}

function setCachedState(key: string, state: CachedUndoState): void {
	if (undoStateCache.has(key)) {
		undoStateCache.delete(key);
	} else if (undoStateCache.size >= MAX_UNDO_CACHE_ENTRIES) {
		const oldest = undoStateCache.keys().next().value;
		if (oldest !== undefined) undoStateCache.delete(oldest);
	}
	undoStateCache.set(key, state);
}

const SAFE_UNDO_SESSION_ID = /^[A-Za-z0-9._-]{1,180}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;

interface UndoPaths {
	svelkaDir: string;
	dir: string;
	path: string;
}

function undoPaths(cwd: string, sessionId: string): UndoPaths {
	const svelkaDir = resolveNakataStateDir(cwd);
	const dir = join(svelkaDir, "undo");
	const file = SAFE_UNDO_SESSION_ID.test(sessionId)
		? `${sessionId}.jsonl`
		: `session-${createHash("sha256").update(sessionId).digest("hex")}.jsonl`;
	return { svelkaDir, dir, path: join(dir, file) };
}

function assertUndoLogSafe(paths: UndoPaths): void {
	for (const path of [paths.svelkaDir, paths.dir, paths.path]) {
		if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
			throw new Error(`undo log refuses symlink: ${path}`);
		}
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(value: unknown, expectedSeq: number, lineNo: number): UndoEntry {
	if (!isObject(value)) throw new Error(`undo log entry ${lineNo} is not an object`);
	if (value.seq !== expectedSeq) {
		throw new Error(`undo log sequence is broken at line ${lineNo}`);
	}
	if (typeof value.path !== "string" || value.path.length === 0) {
		throw new Error(`undo log path is invalid at line ${lineNo}`);
	}
	if (value.before !== null && typeof value.before !== "string") {
		throw new Error(`undo log before-state is invalid at line ${lineNo}`);
	}
	if (typeof value.after !== "string") {
		throw new Error(`undo log after-state is invalid at line ${lineNo}`);
	}
	if (typeof value.at !== "string" || value.at.length === 0) {
		throw new Error(`undo log timestamp is invalid at line ${lineNo}`);
	}
	if (typeof value.tool !== "string" || value.tool.length === 0) {
		throw new Error(`undo log tool is invalid at line ${lineNo}`);
	}
	return value as unknown as UndoEntry;
}

function undoGenesis(cwd: string, sessionId: string): string {
	return createHash("sha256")
		.update(JSON.stringify(["svelka-undo", 2, resolve(cwd), sessionId]))
		.digest("hex");
}

/** Field-boundary-safe canonical payload; no delimiter collision ambiguity. */
function undoFrameHash(prevHash: string, entry: UndoEntry): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				2,
				prevHash,
				entry.seq,
				entry.path,
				entry.before,
				entry.after,
				entry.at,
				entry.tool,
			]),
		)
		.digest("hex");
}

function frameFor(prevHash: string, entry: UndoEntry): UndoFrameV2 {
	return {
		version: 2,
		prevHash,
		hash: undoFrameHash(prevHash, entry),
		entry,
	};
}

function readParsedLog(cwd: string, sessionId: string): ParsedUndoLog {
	const paths = undoPaths(cwd, sessionId);
	assertUndoLogSafe(paths);
	if (!existsSync(paths.path)) {
		return { entries: [], format: "empty", lastHash: undoGenesis(cwd, sessionId) };
	}
	const raw = readFileSync(paths.path, "utf8");
	const entries: UndoEntry[] = [];
	let expectedHash = undoGenesis(cwd, sessionId);
	let format: ParsedUndoLog["format"] = "empty";
	const lines = raw.split("\n");
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (!line || line.trim() === "") continue;
		const lineNo = index + 1;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			throw new Error(`undo log JSON is corrupt at line ${lineNo}`);
		}

		if (isObject(value) && value.version === 2) {
			if (format === "legacy") {
				throw new Error(`undo log mixes legacy and chained records at line ${lineNo}`);
			}
			format = "v2";
			if (
				typeof value.prevHash !== "string" ||
				!HASH_PATTERN.test(value.prevHash) ||
				typeof value.hash !== "string" ||
				!HASH_PATTERN.test(value.hash)
			) {
				throw new Error(`undo log chain fields are invalid at line ${lineNo}`);
			}
			if (value.prevHash !== expectedHash) {
				throw new Error(`undo log hash chain is broken at line ${lineNo}`);
			}
			const entry = parseEntry(value.entry, entries.length, lineNo);
			const recomputed = undoFrameHash(value.prevHash, entry);
			if (recomputed !== value.hash) {
				throw new Error(`undo log hash chain is broken at line ${lineNo}`);
			}
			entries.push(entry);
			expectedHash = value.hash;
			continue;
		}

		if (format === "v2") {
			throw new Error(`undo log signed-to-legacy downgrade at line ${lineNo}`);
		}
		format = "legacy";
		entries.push(parseEntry(value, entries.length, lineNo));
	}
	return { entries, format, lastHash: expectedHash };
}

function serializeV2(
	cwd: string,
	sessionId: string,
	entries: UndoEntry[],
): { content: string; entries: UndoEntry[]; lastHash: string } {
	let previousHash = undoGenesis(cwd, sessionId);
	const normalized = entries.map((entry, seq) => ({ ...entry, seq }));
	const lines: string[] = [];
	for (const entry of normalized) {
		const frame = frameFor(previousHash, entry);
		lines.push(JSON.stringify(frame));
		previousHash = frame.hash;
	}
	return {
		content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
		entries: normalized,
		lastHash: previousHash,
	};
}

function syncDirectory(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function atomicRewrite(paths: UndoPaths, content: string): void {
	assertUndoLogSafe(paths);
	const temporary = `${paths.path}.tmp.${randomUUID()}`;
	let fd: number | undefined;
	try {
		fd = openSync(temporary, "wx", 0o600);
		writeFileSync(fd, content);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		assertUndoLogSafe(paths);
		renameSync(temporary, paths.path);
		chmodSync(paths.path, 0o600);
		syncDirectory(paths.dir);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* best effort */
			}
		}
		try {
			rmSync(temporary, { force: true });
		} catch {
			/* best effort */
		}
		throw error;
	}
}

function ensureV2(
	cwd: string,
	sessionId: string,
	paths: UndoPaths,
	parsed: ParsedUndoLog,
): ParsedUndoLog {
	if (parsed.format !== "legacy") return parsed;
	const migrated = serializeV2(cwd, sessionId, parsed.entries);
	atomicRewrite(paths, migrated.content);
	return {
		entries: migrated.entries,
		format: migrated.entries.length > 0 ? "v2" : "empty",
		lastHash: migrated.lastHash,
	};
}

function appendFrame(paths: UndoPaths, frame: UndoFrameV2): FileStatStamp {
	assertUndoLogSafe(paths);
	const payload = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
	const flags =
		constants.O_WRONLY |
		constants.O_APPEND |
		constants.O_CREAT |
		(constants.O_NOFOLLOW ?? 0);
	const fd = openSync(paths.path, flags, 0o600);
	try {
		let offset = 0;
		while (offset < payload.length) {
			const written = writeSync(fd, payload, offset, payload.length - offset);
			if (written <= 0) throw new Error("undo log short write");
			offset += written;
		}
		let st = fstatSync(fd, { bigint: true });
		if ((Number(st.mode) & 0o777) !== 0o600) {
			fchmodSync(fd, 0o600);
			st = fstatSync(fd, { bigint: true });
		}
		return {
			dev: st.dev,
			ino: st.ino,
			size: st.size,
			mtimeNs: st.mtimeNs,
			ctimeNs: st.ctimeNs,
		};
	} finally {
		closeSync(fd);
	}
}

function readUndoStateFast(
	cwd: string,
	sessionId: string,
	paths: UndoPaths,
	key: string,
): { format: "empty" | "legacy" | "v2"; count: number; lastHash: string; parsed?: ParsedUndoLog } {
	assertUndoLogSafe(paths);
	const currentStat = statStamp(paths.path);
	if (!currentStat) {
		undoStateCache.delete(key);
		if (!existsSync(paths.path)) {
			return {
				format: "empty",
				count: 0,
				lastHash: undoGenesis(cwd, sessionId),
			};
		}
	} else {
		const cached = undoStateCache.get(key);
		if (cached && statMatches(cached.stat, currentStat)) {
			return {
				format: cached.format,
				count: cached.count,
				lastHash: cached.lastHash,
			};
		}
	}

	const parsed = readParsedLog(cwd, sessionId);
	if (parsed.format === "v2") {
		const st = statStamp(paths.path);
		if (st) {
			setCachedState(key, {
				format: "v2",
				count: parsed.entries.length,
				lastHash: parsed.lastHash,
				stat: st,
			});
		}
	} else {
		undoStateCache.delete(key);
	}
	return {
		format: parsed.format,
		count: parsed.entries.length,
		lastHash: parsed.lastHash,
		parsed,
	};
}

export function createUndoLog(cwd: string, sessionId: string): UndoLog {
	const paths = undoPaths(cwd, sessionId);
	assertUndoLogSafe(paths);
	mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
	assertUndoLogSafe(paths);
	chmodSync(paths.dir, 0o700);
	const key = cacheKeyFor(cwd, sessionId, paths.path);

	return {
		record(entry) {
			assertUndoLogSafe(paths);
			let state = readUndoStateFast(cwd, sessionId, paths, key);
			if (state.format === "legacy") {
				const parsed = state.parsed ?? readParsedLog(cwd, sessionId);
				const migrated = ensureV2(cwd, sessionId, paths, parsed);
				state = {
					format: migrated.format,
					count: migrated.entries.length,
					lastHash: migrated.lastHash,
				};
				if (migrated.format === "v2") {
					const st = statStamp(paths.path);
					if (st) {
						setCachedState(key, {
							format: "v2",
							count: migrated.entries.length,
							lastHash: migrated.lastHash,
							stat: st,
						});
					}
				}
			}
			const full: UndoEntry = {
				...entry,
				seq: state.count,
				at: new Date().toISOString(),
			};
			const frame = frameFor(state.lastHash, full);
			const postStat = appendFrame(paths, frame);
			setCachedState(key, {
				format: "v2",
				count: state.count + 1,
				lastHash: frame.hash,
				stat: postStat,
			});
			return full;
		},
		list() {
			const parsed = readParsedLog(cwd, sessionId);
			if (parsed.format === "v2") {
				const st = statStamp(paths.path);
				if (st) {
					setCachedState(key, {
						format: "v2",
						count: parsed.entries.length,
						lastHash: parsed.lastHash,
						stat: st,
					});
				}
			} else {
				undoStateCache.delete(key);
			}
			return parsed.entries;
		},
		undo(nthMostRecent = 1) {
			if (!Number.isInteger(nthMostRecent) || nthMostRecent < 1) {
				throw new Error("undo position must be a positive integer");
			}
			assertUndoLogSafe(paths);
			const parsed = ensureV2(
				cwd,
				sessionId,
				paths,
				readParsedLog(cwd, sessionId),
			);
			const index = parsed.entries.length - nthMostRecent;
			if (index < 0 || index >= parsed.entries.length) return null;
			const target = parsed.entries[index] as UndoEntry;
			try {
				if (target.before === null) {
					rmSync(target.path, { force: true });
				} else {
					mkdirSync(dirname(target.path), { recursive: true });
					writeFileSync(target.path, target.before, "utf8");
				}
			} catch (err) {
				throw new Error(
					`Undo failed for ${target.path}: ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
			}
			const remaining = parsed.entries.filter((_, itemIndex) => itemIndex !== index);
			const rewritten = serializeV2(cwd, sessionId, remaining);
			atomicRewrite(paths, rewritten.content);
			if (remaining.length > 0) {
				const st = statStamp(paths.path);
				if (st) {
					setCachedState(key, {
						format: "v2",
						count: remaining.length,
						lastHash: rewritten.lastHash,
						stat: st,
					});
				} else {
					undoStateCache.delete(key);
				}
			} else {
				undoStateCache.delete(key);
			}
			return target;
		},
		size() {
			return readUndoStateFast(cwd, sessionId, paths, key).count;
		},
	};
}
