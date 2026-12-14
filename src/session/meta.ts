// Per-session metadata, stored alongside the transcript as <id>.meta.json.
// Kept OUT of the JSONL so it never pollutes the conversation replay (same split
// as <id>.usage.json). Currently holds the user-given session name (set via
// /rename) and a monotonic sequence number assigned at session creation time.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { isValidSessionId, resolveSessionPath } from "./store.ts";

export interface SessionMeta {
	/** User-given name for the session (set via /rename). */
	title?: string;
	/** Monotonic sequence number for the project (1-based, assigned at creation). */
	seq?: number;
	/** Epoch ms when the session was created/opened. */
	createdAt?: number;
	/** Epoch ms when the session was closed (process exit). Undefined for live sessions. */
	closedAt?: number;
	/** Epoch ms when the user archived the session. */
	archivedAt?: number;
}

const MAX_SESSION_META_BYTES = 4 * 1024;
const SEQ_HIGHWATER_FILE = ".seq.highwater";
const MAX_SEQ_HIGHWATER_BYTES = 256;

function readSeqHighwater(dir: string): { maxSeq: number; metaCount: number } | undefined {
	const hwPath = join(dir, SEQ_HIGHWATER_FILE);
	try {
		const st = lstatSync(hwPath);
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SEQ_HIGHWATER_BYTES) return undefined;
		const parsed = JSON.parse(readFileSync(hwPath, "utf8")) as {
			version?: unknown;
			maxSeq?: unknown;
			metaCount?: unknown;
		};
		if (parsed.version !== 1) return undefined;
		const maxSeq = nonNegativeSafeInteger(parsed.maxSeq);
		const metaCount = nonNegativeSafeInteger(parsed.metaCount);
		if (maxSeq === undefined || metaCount === undefined) return undefined;
		return { maxSeq, metaCount };
	} catch {
		return undefined;
	}
}

function writeSeqHighwater(dir: string, maxSeq: number, metaCount: number): void {
	const hwPath = join(dir, SEQ_HIGHWATER_FILE);
	const tmp = `${hwPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(
			tmp,
			`${JSON.stringify({ version: 1, maxSeq, metaCount })}\n`,
			{ encoding: "utf8", mode: 0o600 },
		);
		renameSync(tmp, hwPath);
		chmodSync(hwPath, 0o600);
	} catch {
		try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
	}
}

function invalidateSeqHighwater(dir: string): void {
	try {
		rmSync(join(dir, SEQ_HIGHWATER_FILE), { force: true });
	} catch {
		/* best effort */
	}
}

function metaPath(cwd: string, id: string, home: string): string {
	if (!isValidSessionId(id)) throw new Error("invalid session id");
	return resolveSessionPath(cwd, id, home).replace(/\.jsonl$/, ".meta.json");
}

function readMetaTextBounded(path: string): { raw: string; stamp: string } | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > MAX_SESSION_META_BYTES) return undefined;
		const size = Math.max(0, Math.floor(before.size));
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const count = readSync(fd, buffer, offset, size - offset, null);
			if (count === 0) break;
			offset += count;
		}
		const after = fstatSync(fd);
		if (offset !== size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) return undefined;
		return {
			raw: buffer.toString("utf8"),
			stamp: `${after.mtimeMs}:${after.size}`,
		};
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
	}
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
	return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

function parseSessionMetaRaw(raw: string): SessionMeta {
	try {
		const o = JSON.parse(raw) as Partial<SessionMeta>;
		return {
			title: typeof o.title === "string" ? o.title.slice(0, 80) : undefined,
			seq: Number.isSafeInteger(o.seq) && (o.seq as number) > 0 ? o.seq : undefined,
			createdAt: nonNegativeSafeInteger(o.createdAt),
			closedAt: nonNegativeSafeInteger(o.closedAt),
			archivedAt: nonNegativeSafeInteger(o.archivedAt),
		};
	} catch {
		return {};
	}
}

/**
 * Load session metadata from a pre-resolved `.meta.json` path (avoids repeated
 * `realpathSync` calls when scanning thousands of sessions in one directory).
 */
export function loadSessionMetaByPath(path: string): SessionMeta {
	const cached = metaCache.get(path);
	if (cached !== undefined) {
		try {
			const stat = statSync(path);
			const stamp = `${stat.mtimeMs}:${stat.size}`;
			if (cached.stamp === stamp) return { ...cached.meta };
		} catch {
			metaCache.delete(path);
			return {};
		}
	}
	const loaded = readMetaTextBounded(path);
	if (loaded === undefined) {
		metaCache.delete(path);
		return {};
	}
	const meta = parseSessionMetaRaw(loaded.raw);
	if (metaCache.size >= MAX_META_CACHE_ENTRIES) {
		const oldest = metaCache.keys().next().value;
		if (oldest !== undefined) metaCache.delete(oldest);
	}
	metaCache.set(path, { stamp: loaded.stamp, meta });
	return { ...meta };
}

export function loadSessionMeta(
	cwd: string,
	id: string,
	home: string = runtimeHome(),
): SessionMeta {
	let path: string;
	try { path = metaPath(cwd, id, home); } catch { return {}; }
	return loadSessionMetaByPath(path);
}

const MAX_META_CACHE_ENTRIES = 1024;
const metaCache = new Map<string, { stamp: string; meta: SessionMeta }>();

/**
 * Persist a SessionMeta object to <id>.meta.json. Merges with existing fields
 * so callers can set one field without clobbering others.
 */
export function saveSessionMeta(
	cwd: string,
	id: string,
	patch: Partial<SessionMeta>,
	home: string = runtimeHome(),
): SessionMeta {
	const path = metaPath(cwd, id, home);
	return withDirLock(`${path}.lock`, () => {
		// The merge must happen under the same cross-process lock as the rename.
		// Otherwise two terminals can both read the same old object, patch
		// different fields (title vs closedAt/archive), and the later rename drops
		// the earlier update even though both callers used the documented merge API.
		const existing = loadSessionMeta(cwd, id, home);
		const merged: SessionMeta = { ...existing, ...patch };
		// An explicitly supplied undefined deletes a field. A missing property still
		// means "leave unchanged", preserving the patch/merge contract.
		if (Object.hasOwn(patch, "title") && patch.title === undefined) {
			delete merged.title;
		}
		if (Object.hasOwn(patch, "seq") && patch.seq === undefined) {
			delete merged.seq;
		}
		if (Object.hasOwn(patch, "createdAt") && patch.createdAt === undefined) {
			delete merged.createdAt;
		}
		if (Object.hasOwn(patch, "closedAt") && patch.closedAt === undefined) {
			delete merged.closedAt;
		}
		if (Object.hasOwn(patch, "archivedAt") && patch.archivedAt === undefined) {
			delete merged.archivedAt;
		}
		// Remove undefined fields to keep the file clean
		const cleaned: Record<string, unknown> = {};
		if (merged.title !== undefined) cleaned.title = merged.title;
		if (merged.seq !== undefined) cleaned.seq = merged.seq;
		if (merged.createdAt !== undefined) cleaned.createdAt = merged.createdAt;
		if (merged.closedAt !== undefined) cleaned.closedAt = merged.closedAt;
		if (merged.archivedAt !== undefined) cleaned.archivedAt = merged.archivedAt;
		// Atomic write (temp + rename): an in-place writeFileSync uses O_TRUNC, so a
		// crash or concurrent reader during the truncate window sees an empty/partial
		// file and a reload could clobber the whole meta with defaults. rename(2) is
		// atomic on the same filesystem — a reader sees old or new, never a hole.
		const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
		try {
			writeFileSync(tmp, JSON.stringify(cleaned) + "\n", { encoding: "utf8", mode: 0o600 });
			renameSync(tmp, path);
			chmodSync(path, 0o600);
			if (Object.hasOwn(patch, "seq")) {
				invalidateSeqHighwater(dirname(path));
			}
		} catch (error) {
			try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
			throw error;
		}
		return merged;
	});
}

/**
 * Set (or, with an empty string, clear) the session title. Collapses whitespace
 * to a single line and caps the length so a runaway name can't bloat /resume.
 * Returns the stored title (clamped), or undefined if it was cleared.
 */
export function setSessionTitle(
	cwd: string,
	id: string,
	title: string,
	home: string = runtimeHome(),
): string | undefined {
	const clean = title.replace(/\s+/g, " ").trim().slice(0, 80);
	if (!clean) {
		saveSessionMeta(cwd, id, { title: undefined }, home);
		return undefined;
	}
	return saveSessionMeta(cwd, id, { title: clean }, home).title;
}

function scanOrReadSeqState(
	cwd: string,
	home: string,
): { dir: string; maxSeq: number; metaFiles: string[] } {
	// Derive the project dir path from a dummy session id; we only need the
	// directory, not a real session. projectDir is exported from store.ts
	// but not directly — resolveSessionPath gives us the dir.
	const dir = metaPath(
		cwd,
		"00000000-0000-4000-8000-000000000000",
		home,
	).replace(/[^/]+$/, "");
	const metaFiles: string[] = [];
	try {
		for (const f of readdirSync(dir)) {
			if (!f.endsWith(".meta.json")) continue;
			const id = f.slice(0, -".meta.json".length);
			if (!isValidSessionId(id)) continue;
			metaFiles.push(f);
		}
	} catch {
		return { dir, maxSeq: 0, metaFiles: [] };
	}
	if (metaFiles.length === 0) return { dir, maxSeq: 0, metaFiles };
	const hw = readSeqHighwater(dir);
	if (hw && hw.metaCount === metaFiles.length) {
		return { dir, maxSeq: hw.maxSeq, metaFiles };
	}
	let maxSeq = 0;
	for (const f of metaFiles) {
		const meta = loadSessionMetaByPath(join(dir, f));
		if (typeof meta.seq === "number" && meta.seq > maxSeq) maxSeq = meta.seq;
	}
	writeSeqHighwater(dir, maxSeq, metaFiles.length);
	return { dir, maxSeq, metaFiles };
}

/**
 * Compute the next monotonic sequence number for a project using the O(1)
 * `.seq.highwater` counter when `.meta.json` count matches, falling back to a
 * full `.meta.json` scan whenever files were added, removed, or edited directly.
 * Returns 1 for the first session in a project.
 */
export function getNextSeq(cwd: string, home: string = runtimeHome()): number {
	return scanOrReadSeqState(cwd, home).maxSeq + 1;
}

/**
 * Atomically allocate the next monotonic seq and persist `<id>.meta.json`
 * plus the `.seq.highwater` counter. Caller MUST hold `<dir>/.seq.lock`.
 */
export function allocateAndSaveSessionSeq(
	cwd: string,
	id: string,
	createdAt: number,
	home: string = runtimeHome(),
): number {
	const { dir, maxSeq, metaFiles } = scanOrReadSeqState(cwd, home);
	const next = maxSeq + 1;
	saveSessionMeta(cwd, id, { seq: next, createdAt }, home);
	const alreadyPresent = metaFiles.includes(`${id}.meta.json`);
	writeSeqHighwater(dir, next, alreadyPresent ? metaFiles.length : metaFiles.length + 1);
	return next;
}
