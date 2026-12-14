// Persisted prompt history, survives restarts. Stored as
// <runtimeHome>/.svelka/history (oldest first, newest last).
//
// Best-effort: any I/O error degrades to in-memory-only and never throws into the
// TUI input loop. Written 0600 because a prompt can contain sensitive text (same
// posture as auth.json); shell history (~/.bash_history) is the precedent.

import {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { runtimeHome } from "../../profile/runtime.ts";
import { atomicWriteFile } from "../../utils/atomic-write.ts";
import { MAX_HISTORY_ENTRY_CHARS } from "../limits.ts";

/** Max prompts retained on disk; older entries are dropped on append. */
const MAX_HISTORY = 1000;
/** Maximum bytes read from persisted history during interactive startup. */
const MAX_HISTORY_FILE_BYTES = 8 * 1024 * 1024;

function historyPath(home: string): string {
	return join(home, ".svelka", "history");
}

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

function trustedHistoryDir(path: string, create: boolean): boolean {
	const dir = dirname(path);
	try {
		if (!existsSync(dir)) {
			if (!create) return false;
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		const stat = lstatSync(dir);
		return stat.isDirectory() && !stat.isSymbolicLink();
	} catch {
		return false;
	}
}

// Decode one physical line into a prompt. New format: a JSON-encoded string, so
// a multi-line prompt survives as ONE line (its newlines escaped). Legacy format:
// a bare single-line prompt. Try JSON, fall back to the raw line for migration.
function decodeLine(raw: string): string | null {
	const line = raw.replace(/\r$/, "");
	if (!line) return null;
	if (line.startsWith('"')) {
		try {
			const v: unknown = JSON.parse(line);
			if (typeof v === "string") return v;
		} catch {
			/* not JSON after all → treat as a legacy raw line */
		}
	}
	return line;
}

function readHistoryTail(path: string): string {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return "";
	const bytes = Math.min(stat.size, MAX_HISTORY_FILE_BYTES);
	const start = stat.size - bytes;
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(bytes);
		let read = 0;
		while (read < bytes) {
			const n = readSync(fd, buffer, read, bytes - read, start + read);
			if (n === 0) break;
			read += n;
		}
		let text = buffer.subarray(0, read).toString("utf8");
		if (start > 0) {
			// The bounded window may begin in the middle of a JSON-encoded entry.
			// Drop only that partial first physical line; every later line is intact.
			const firstNewline = text.indexOf("\n");
			text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
		}
		return text;
	} finally {
		closeSync(fd);
	}
}

/** Load persisted prompt history (oldest first). Empty array on miss/error. */
export function loadHistory(home: string = runtimeHome()): string[] {
	const path = historyPath(home);
	// Prompt history is sensitive. Never follow a user-writable symlinked state
	// directory or leaf into some unrelated file and surface its contents through
	// Up-arrow/Ctrl+R recall.
	if (!trustedHistoryDir(path, false) || isSymlink(path) || !existsSync(path)) return [];
	try {
		return readHistoryTail(path)
			.split("\n")
			.map(decodeLine)
			.filter((l): l is string => l !== null && l.length > 0)
			.slice(-MAX_HISTORY);
	} catch {
		return [];
	}
}

/**
 * Append one submitted prompt. No-op on empty/whitespace or when it equals the
 * most recent entry (consecutive dedup, matching the in-memory history).
 */
export function appendHistory(line: string, home: string = runtimeHome()): void {
	const trimmed = line.trim();
	if (!trimmed) return;
	// The live TUI already recalls at most MAX_HISTORY_ENTRY_CHARS. Persist the
	// same bounded tail so a sequence of huge prompts cannot grow startup state
	// toward hundreds of megabytes or more.
	const bounded = trimmed.slice(-MAX_HISTORY_ENTRY_CHARS);
	const path = historyPath(home);
	try {
		if (!trustedHistoryDir(path, true)) return;
		// loadHistory refuses a symlink leaf, so a pre-existing link contributes no
		// target contents. atomicWriteFile writes a private temporary sibling and
		// rename-replaces the leaf, which replaces the link itself rather than
		// following it to overwrite an arbitrary target.
		const existing = loadHistory(home);
		if (existing[existing.length - 1] === bounded) return;
		const next = [...existing, bounded].slice(-MAX_HISTORY);
		// JSON-encode each entry so a multi-line prompt stays ONE physical line
		// (embedded newlines escaped) instead of splitting into N bogus entries on
		// the next load (up-arrow / Ctrl+R would recall fragments).
		atomicWriteFile(path, `${next.map((e) => JSON.stringify(e)).join("\n")}\n`, {
			replaceSymlink: true,
		});
	} catch {
		// best-effort persistence; never break the input loop
	}
}
