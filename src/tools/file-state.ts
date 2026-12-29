// Shared read-before-write contract for file-mutating tools.
//
// Read, Edit, Write, MultiEdit and NotebookEdit all enforce the same
// `ctx.readFileState` protocol: a file must be read in this session before it
// can be overwritten, and an mtime bump only counts as external mutation when
// the content actually changed (cloud sync and antivirus touch mtime without
// changing bytes). Keeping the rule here prevents the five implementations
// from drifting apart.

import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import type { ToolContext } from "./types.ts";

export const READ_REQUIRED_MESSAGE =
	"File has not been read yet. Read it first before writing to it.";

export const STALE_READ_MESSAGE =
	"File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.";

/** Canonical key for readFileState: a normalized absolute path. */
export function stateKey(absPath: string): string {
	return normalize(absPath);
}

/** Resolve a tool argument against the session cwd without double-resolving. */
export function resolveToolPath(cwd: string, path: string): string {
	return isAbsolute(path) ? normalize(path) : resolve(cwd, path);
}

/** Expand `~` / `~/` before resolving a tool path against the session cwd. */
export function expandToolPath(filePath: string, cwd: string): string {
	let p = filePath;
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
	return resolveToolPath(cwd, p);
}

export function normalizeNewlines(content: string): string {
	return content.replaceAll("\r\n", "\n");
}

/**
 * Only UTF-16LE BOM (0xFF 0xFE) gets "utf16le"; everything else stays "utf8",
 * including a UTF-8 BOM (which Node keeps as U+FEFF for callers to strip).
 */
export function detectBufferEncoding(buffer: Buffer): BufferEncoding {
	if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
		return "utf16le";
	}
	return "utf8";
}

/**
 * Validate the read-before-write contract for an existing file.
 *
 * Returns the user-facing error message when the write must be refused, or
 * null when it may proceed. `disk` carries what the tool already read: the
 * current content (any line endings) and the current mtime in ms (0 when
 * unknown, which skips the staleness comparison).
 */
export function freshReadError(
	ctx: ToolContext,
	absPath: string,
	disk: { content: string; mtimeMs?: number },
): string | null {
	const read = ctx.readFileState.get(stateKey(absPath));
	if (!read) return READ_REQUIRED_MESSAGE;
	const mtime = disk.mtimeMs ?? 0;
	if (mtime > read.timestamp && normalizeNewlines(disk.content) !== normalizeNewlines(read.content)) {
		return STALE_READ_MESSAGE;
	}
	return null;
}

/** Record post-write content + mtime so the next edit is not flagged stale. */
export async function recordFileState(
	ctx: ToolContext,
	absPath: string,
	content: string,
): Promise<void> {
	let mtime = 0;
	try {
		mtime = Math.floor((await stat(absPath)).mtimeMs);
	} catch {
		// The file should exist; fall back to 0 so a later edit re-reads.
	}
	ctx.readFileState.set(stateKey(absPath), {
		content: normalizeNewlines(content),
		timestamp: mtime,
	});
}

/**
 * Ensure `dir` exists without invoking recursive mkdir on already-present
 * ancestors (which on macOS `/private/var/folders/_g/...` can raise EACCES).
 */
export async function ensureParentDir(dir: string): Promise<void> {
	try {
		const st = await stat(dir);
		if (st.isDirectory()) return;
	} catch (err: unknown) {
		if ((err as { code?: string }).code !== "ENOENT") throw err;
	}
	const missing: string[] = [];
	let cur = dir;
	while (true) {
		try {
			await stat(cur);
			break;
		} catch (err: unknown) {
			if ((err as { code?: string }).code !== "ENOENT") throw err;
			missing.push(cur);
			const parent = dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
	}
	for (let i = missing.length - 1; i >= 0; i--) {
		const target = missing[i]!;
		try {
			await mkdir(target);
		} catch (err: unknown) {
			if ((err as { code?: string }).code === "EEXIST") {
				const st = await stat(target);
				if (st.isDirectory()) continue;
			}
			throw err;
		}
	}
}

/** Sync variant for callers that already know the post-write mtime. */
export function recordFileStateAt(
	ctx: ToolContext,
	absPath: string,
	content: string,
	mtimeMs: number,
): void {
	ctx.readFileState.set(stateKey(absPath), {
		content: normalizeNewlines(content),
		timestamp: mtimeMs,
	});
}
