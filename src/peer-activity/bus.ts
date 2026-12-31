import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

const VERSION = 1;
const ACTOR = "ChatGPT Peer";
const MAX_EVENT_CHARS = 12_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES = 256 * 1024;
const DEFAULT_INTERVAL_MS = 150;
const INITIAL_REPLAY_MS = 60_000;
const GIT_SCOPE_TIMEOUT_MS = 2_000;
const DIR_REVALIDATE_MS = 2_000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const READ_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW;
const APPEND_FLAGS = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | O_NOFOLLOW;
const TRUNC_FLAGS = fsConstants.O_WRONLY | fsConstants.O_TRUNC | fsConstants.O_CREAT | O_NOFOLLOW;

export type PeerActivityEvent =
	| PeerEventBase & { type: "session_start" | "session_end" | "turn"; actor: string }
	| PeerEventBase & {
			type: "tool_start";
			actor: string;
			callId: string;
			name: string;
			preview?: string;
			diff?: string;
	  }
	| PeerEventBase & {
			type: "tool_output";
			actor: string;
			callId: string;
			chunk: string;
	  }
	| PeerEventBase & {
			type: "tool_finish";
			actor: string;
			callId: string;
			content: string;
			isError: boolean;
	  };

interface PeerEventBase {
	v: 1;
	seq: number;
	sessionId: string;
	pid: number;
	createdAt: number;
}

type PeerActivityPayload = PeerActivityEvent extends infer Event
	? Event extends PeerActivityEvent
		? Omit<Event, keyof PeerEventBase>
		: never
	: never;
function canonicalRoot(cwd: string): string {
	try {
		return realpathSync(cwd);
	} catch {
		return resolve(cwd);
	}
}

const repoScopeCache = new Map<string, string>();

export function peerRepoScope(cwd: string): string {
	const cached = repoScopeCache.get(cwd);
	if (cached !== undefined) return cached;
	const scope = resolvePeerRepoScope(cwd);
	repoScopeCache.set(cwd, scope);
	return scope;
}

function resolvePeerRepoScope(cwd: string): string {
	try {
		const common = execFileSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-common-dir"],
			{
				cwd,
				timeout: GIT_SCOPE_TIMEOUT_MS,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
		if (common) return canonicalRoot(common);
	} catch {
		// Non-Git projects scope activity by canonical cwd instead.
	}
	return canonicalRoot(cwd);
}

export function peerRepoScopeKey(cwd: string): string {
	return createHash("sha256").update(peerRepoScope(cwd)).digest("hex").slice(0, 16);
}

function eventDir(cwd: string, activityHome?: string): string {
	const key = peerRepoScopeKey(cwd);
	const home = resolve(
		activityHome ?? join(homedir(), ".svelka", "peer-activity"),
	);
	return join(home, key);
}

interface ValidatedDir {
	dev: number;
	ino: number;
	size: number;
	ctimeMs: number;
	mtimeMs: number;
	validatedAt: number;
}

function assertDirAndFileSafe(dir: string, path?: string): void {
	assertNoSymlinkAncestors(dir, "peer activity");
	const dirStat = lstatSync(dir, { throwIfNoEntry: false });
	if (dirStat?.isSymbolicLink()) {
		throw new Error(`peer activity refuses symlink: ${dir}`);
	}
	if (path) {
		const fileStat = lstatSync(path, { throwIfNoEntry: false });
		if (fileStat?.isSymbolicLink()) {
			throw new Error(`peer activity refuses symlink: ${path}`);
		}
	}
}


// Length of an incomplete UTF-8 sequence at the end of a byte window (0 when
// the window ends on a character boundary). Only lead + continuation bytes are
// considered; invalid lead bytes (0xC0/0xC1, 0xF5-0xFF) are left in the decoded
// text as before so a malformed file cannot stall the cursor on a byte that will
// never become a valid character.
function incompleteUtf8TailLength(buf: Buffer): number {
	for (let back = 1; back <= 3 && back <= buf.length; back++) {
		const lead = buf[buf.length - back];
		if (lead === undefined) break;
		if (lead >= 0xc0) {
			const expected =
				lead >= 0xf0 && lead <= 0xf4
					? 4
					: lead >= 0xe0 && lead <= 0xef
						? 3
						: lead >= 0xc2 && lead <= 0xdf
							? 2
							: 0;
			if (expected === 0) return 0;
			for (let j = buf.length - back + 1; j < buf.length; j++) {
				const c = buf[j]!;
				if (c < 0x80 || c > 0xbf) return 0;
			}
			return expected > back ? back : 0;
		}
		if (lead < 0x80) return 0;
	}
	return 0;
}

function validateDirCached(
	dir: string,
	prev: ValidatedDir | null,
	now: number,
	force = false,
): ValidatedDir {
	const st = lstatSync(dir, { throwIfNoEntry: false });
	if (!st) {
		throw new Error(`peer activity directory missing: ${dir}`);
	}
	if (st.isSymbolicLink()) {
		throw new Error(`peer activity refuses symlink: ${dir}`);
	}
	if (!st.isDirectory()) {
		throw new Error(`peer activity expects directory: ${dir}`);
	}
	if (
		!force &&
		prev !== null &&
		prev.dev === st.dev &&
		prev.ino === st.ino &&
		prev.size === st.size &&
		prev.ctimeMs === st.ctimeMs &&
		prev.mtimeMs === st.mtimeMs &&
		now - prev.validatedAt < DIR_REVALIDATE_MS
	) {
		return prev;
	}
	assertNoSymlinkAncestors(dir, "peer activity");
	return {
		dev: st.dev,
		ino: st.ino,
		size: st.size,
		ctimeMs: st.ctimeMs,
		mtimeMs: st.mtimeMs,
		validatedAt: now,
	};
}

function bounded(value: string | undefined, max = MAX_EVENT_CHARS): string | undefined {
	if (value === undefined) return undefined;
	return value.length <= max ? value : `${value.slice(0, max)}\n[truncated]`;
}

export class PeerActivityWriter {
	readonly path: string;
	private readonly dir: string;
	private seq = 0;
	private validatedDir: ValidatedDir | null = null;
	private fileDev: number | null = null;
	private fileIno: number | null = null;

	constructor(
		readonly cwd: string,
		readonly sessionId: string,
		readonly actor = ACTOR,
		readonly activityHome?: string,
	) {
		this.dir = eventDir(cwd, activityHome);
		this.path = join(this.dir, `${sessionId}.jsonl`);
		assertDirAndFileSafe(this.dir, this.path);
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		assertDirAndFileSafe(this.dir, this.path);
		this.validatedDir = validateDirCached(this.dir, null, Date.now(), true);
	}

	private append(payload: PeerActivityPayload): void {
		const now = Date.now();
		const event = {
			...payload,
			v: VERSION,
			seq: ++this.seq,
			sessionId: this.sessionId,
			pid: process.pid,
			createdAt: now,
		} as PeerActivityEvent;
		const line = `${JSON.stringify(event)}\n`;
		try {
			this.validatedDir = validateDirCached(this.dir, this.validatedDir, now);
			if (!O_NOFOLLOW && lstatSync(this.path, { throwIfNoEntry: false })?.isSymbolicLink()) {
				throw new Error(`peer activity refuses symlink: ${this.path}`);
			}
			let fd = openSync(this.path, APPEND_FLAGS, 0o600);
			try {
				const st = fstatSync(fd);
				if (!st.isFile()) return;
				if (this.fileIno !== null && (st.ino !== this.fileIno || st.dev !== this.fileDev)) {
					this.validatedDir = validateDirCached(this.dir, this.validatedDir, now, true);
				}
				this.fileDev = st.dev;
				this.fileIno = st.ino;
				if (st.size > MAX_FILE_BYTES) {
					closeSync(fd);
					fd = -1;
					this.validatedDir = validateDirCached(this.dir, this.validatedDir, now, true);
					if (!O_NOFOLLOW && lstatSync(this.path, { throwIfNoEntry: false })?.isSymbolicLink()) {
						throw new Error(`peer activity refuses symlink: ${this.path}`);
					}
					fd = openSync(this.path, TRUNC_FLAGS, 0o600);
					const rotSt = fstatSync(fd);
					if (!rotSt.isFile()) return;
					this.fileDev = rotSt.dev;
					this.fileIno = rotSt.ino;
				}
				writeSync(fd, line, null, "utf8");
			} finally {
				if (fd >= 0) closeSync(fd);
			}
		} catch {
			this.validatedDir = null;
			this.fileDev = null;
			this.fileIno = null;
			// Observability is best-effort and must never block peer execution.
		}
	}
	sessionStart(): void {
		this.append({ type: "session_start", actor: this.actor });
	}

	turn(): void {
		this.append({ type: "turn", actor: this.actor });
	}

	toolStart(input: {
		callId: string;
		name: string;
		preview?: string;
		diff?: string;
	}): void {
		this.append({
			type: "tool_start",
			actor: this.actor,
			callId: input.callId,
			name: input.name.slice(0, 256),
			preview: bounded(input.preview, 2_000),
			diff: bounded(input.diff, 8_000),
		});
	}

	toolOutput(callId: string, chunk: string): void {
		if (!chunk) return;
		this.append({
			type: "tool_output",
			actor: this.actor,
			callId,
			chunk: bounded(chunk, 4_000) ?? "",
		});
	}

	toolFinish(callId: string, content: string, isError = false): void {
		this.append({
			type: "tool_finish",
			actor: this.actor,
			callId,
			content: bounded(content, 8_000) ?? "",
			isError,
		});
	}

	sessionEnd(): void {
		this.append({ type: "session_end", actor: this.actor });
	}
}

function isPeerActivityEvent(value: unknown): value is PeerActivityEvent {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	if (row.v !== VERSION || typeof row.sessionId !== "string") return false;
	if (typeof row.seq !== "number" || typeof row.createdAt !== "number") return false;
	if (typeof row.actor !== "string" || typeof row.type !== "string") return false;
	if (row.type === "session_start" || row.type === "session_end" || row.type === "turn") {
		return true;
	}
	if (row.type === "tool_start") {
		return (
			typeof row.callId === "string" &&
			typeof row.name === "string" &&
			(row.preview === undefined || typeof row.preview === "string") &&
			(row.diff === undefined || typeof row.diff === "string")
		);
	}
	if (row.type === "tool_output") {
		return typeof row.callId === "string" && typeof row.chunk === "string";
	}
	if (row.type === "tool_finish") {
		return (
			typeof row.callId === "string" &&
			typeof row.content === "string" &&
			typeof row.isError === "boolean"
		);
	}
	return false;
}

function parseLines(text: string): PeerActivityEvent[] {
	const out: PeerActivityEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isPeerActivityEvent(parsed)) out.push(parsed);
		} catch {
			// A partial/torn line is ignored; the next poll can read a complete event.
		}
	}
	return out;
}

export interface PeerActivityPollerOptions {
	cwd: string;
	onEvent: (event: PeerActivityEvent) => void;
	activityHome?: string;
	intervalMs?: number;
	initialReplayMs?: number;
}

interface Cursor {
	offset: number;
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	partial: string;
	skipLeadingPartial: boolean;
}
export function createPeerActivityPoller(options: PeerActivityPollerOptions): {
	start: () => void;
	stop: () => void;
	pollNow: () => void;
} {
	const dir = eventDir(options.cwd, options.activityHome);
	const cursors = new Map<string, Cursor>();
	const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
	const initialReplayMs = options.initialReplayMs ?? INITIAL_REPLAY_MS;
	let timer: ReturnType<typeof setInterval> | null = null;
	let validatedDir: ValidatedDir | null = null;
	let cachedFiles: string[] | null = null;

	const pollFile = (file: string, now: number): void => {
		const path = join(dir, file);
		const stats = lstatSync(path, { throwIfNoEntry: false });
		if (!stats || stats.isSymbolicLink() || !stats.isFile()) {
			cursors.delete(file);
			return;
		}
		let cursor = cursors.get(file);
		if (
			cursor &&
			stats.dev === cursor.dev &&
			stats.ino === cursor.ino &&
			stats.size === cursor.offset &&
			stats.size === cursor.size &&
			stats.mtimeMs === cursor.mtimeMs &&
			stats.ctimeMs === cursor.ctimeMs
		) {
			return;
		}
		if (!cursor) {
			const recent = now - stats.mtimeMs <= initialReplayMs;
			const offset = recent ? Math.max(0, stats.size - MAX_READ_BYTES) : stats.size;
			cursor = {
				offset,
				dev: stats.dev,
				ino: stats.ino,
				size: stats.size,
				mtimeMs: stats.mtimeMs,
				ctimeMs: stats.ctimeMs,
				partial: "",
				skipLeadingPartial: recent && offset > 0,
			};
			cursors.set(file, cursor);
		} else if (stats.dev !== cursor.dev || stats.ino !== cursor.ino || stats.size < cursor.offset) {
			cursor.offset = 0;
			cursor.dev = stats.dev;
			cursor.ino = stats.ino;
			cursor.partial = "";
			cursor.skipLeadingPartial = false;
		}
		if (stats.size === cursor.offset) {
			cursor.size = stats.size;
			cursor.mtimeMs = stats.mtimeMs;
			cursor.ctimeMs = stats.ctimeMs;
			return;
		}

		const available = Math.min(stats.size - cursor.offset, MAX_READ_BYTES);
		if (stats.size - cursor.offset > MAX_READ_BYTES) {
			cursor.offset = stats.size - MAX_READ_BYTES;
			cursor.partial = "";
			cursor.skipLeadingPartial = true;
		}
		let fd: number;
		try {
			fd = openSync(path, READ_FLAGS);
		} catch {
			return;
		}
		try {
			const fstat = fstatSync(fd);
			if (!fstat.isFile()) return;
			const buffer = Buffer.allocUnsafe(available);
			const read = readSync(fd, buffer, 0, available, cursor.offset);
			// A read can land in the middle of a multi-byte UTF-8 sequence. Hold
			// back the incomplete trailing bytes (do not advance the byte offset
			// past them) so the next poll re-reads them from the char boundary.
			const decodedBytes = buffer.subarray(0, read);
			const utf8Tail = incompleteUtf8TailLength(decodedBytes);
			cursor.offset += read - utf8Tail;
			cursor.dev = fstat.dev;
			cursor.ino = fstat.ino;
			cursor.size = fstat.size;
			cursor.mtimeMs = fstat.mtimeMs;
			cursor.ctimeMs = fstat.ctimeMs;
			let text = cursor.partial + decodedBytes.subarray(0, read - utf8Tail).toString("utf8");
			if (cursor.skipLeadingPartial) {
				const firstNewline = text.indexOf("\n");
				if (firstNewline >= 0) text = text.slice(firstNewline + 1);
				cursor.skipLeadingPartial = false;
			}
			const lastNewline = text.lastIndexOf("\n");
			if (lastNewline < 0) {
				cursor.partial = text.slice(-MAX_EVENT_CHARS);
				return;
			}
			cursor.partial = text.slice(lastNewline + 1).slice(-MAX_EVENT_CHARS);
			for (const event of parseLines(text.slice(0, lastNewline + 1))) {
				options.onEvent(event);
			}
		} catch {
			// Best-effort observer: malformed/deleted files never take down the TUI.
		} finally {
			closeSync(fd);
		}
	};

	const pollNow = (): void => {
		const now = Date.now();
		const dirStat = lstatSync(dir, { throwIfNoEntry: false });
		if (!dirStat) {
			validatedDir = null;
			cachedFiles = null;
			cursors.clear();
			return;
		}
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			validatedDir = null;
			cachedFiles = null;
			return;
		}
		const dirUnchanged =
			validatedDir !== null &&
			validatedDir.dev === dirStat.dev &&
			validatedDir.ino === dirStat.ino &&
			validatedDir.size === dirStat.size &&
			validatedDir.ctimeMs === dirStat.ctimeMs &&
			validatedDir.mtimeMs === dirStat.mtimeMs;
		const needRevalidate = !dirUnchanged || now - validatedDir!.validatedAt >= DIR_REVALIDATE_MS;
		if (needRevalidate) {
			try {
				assertNoSymlinkAncestors(dir, "peer activity");
			} catch {
				validatedDir = null;
				cachedFiles = null;
				return;
			}
			validatedDir = {
				dev: dirStat.dev,
				ino: dirStat.ino,
				size: dirStat.size,
				ctimeMs: dirStat.ctimeMs,
				mtimeMs: dirStat.mtimeMs,
				validatedAt: now,
			};
		}
		let files: string[];
		if (cachedFiles !== null && dirUnchanged && !needRevalidate) {
			files = cachedFiles;
		} else {
			try {
				files = readdirSync(dir)
					.filter((name) => /^[0-9a-f-]{16,64}\.jsonl$/i.test(name))
					.slice(0, 64);
			} catch {
				return;
			}
			cachedFiles = files;
			if (cursors.size > files.length) {
				const active = new Set(files);
				for (const key of cursors.keys()) {
					if (!active.has(key)) cursors.delete(key);
				}
			}
		}
		for (const file of files) pollFile(file, now);
	};

	return {
		start: () => {
			if (timer) return;
			pollNow();
			timer = setInterval(pollNow, intervalMs);
			timer.unref?.();
		},
		stop: () => {
			if (!timer) return;
			clearInterval(timer);
			timer = null;
		},
		pollNow,
	};
}
