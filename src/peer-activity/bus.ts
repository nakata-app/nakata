import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	statSync,
	writeFileSync,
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

function eventPath(cwd: string, sessionId: string, activityHome?: string): string {
	return join(eventDir(cwd, activityHome), `${sessionId}.jsonl`);
}

function assertPeerActivityPathSafe(
	cwd: string,
	path?: string,
	activityHome?: string,
): void {
	const dir = eventDir(cwd, activityHome);
	for (const candidate of [dir, path].filter(
		(value): value is string => Boolean(value),
	)) {
		assertNoSymlinkAncestors(candidate, "peer activity");
		if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) {
			throw new Error(`peer activity refuses symlink: ${candidate}`);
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

function bounded(value: string | undefined, max = MAX_EVENT_CHARS): string | undefined {
	if (value === undefined) return undefined;
	return value.length <= max ? value : `${value.slice(0, max)}\n[truncated]`;
}

export class PeerActivityWriter {
	readonly path: string;
	private seq = 0;

	constructor(
		readonly cwd: string,
		readonly sessionId: string,
		readonly actor = ACTOR,
		readonly activityHome?: string,
	) {
		this.path = eventPath(cwd, sessionId, activityHome);
		assertPeerActivityPathSafe(cwd, this.path, activityHome);
		mkdirSync(eventDir(cwd, activityHome), { recursive: true, mode: 0o700 });
		assertPeerActivityPathSafe(cwd, this.path, activityHome);
	}

	private append(payload: PeerActivityPayload): void {
		const event = {
			...payload,
			v: VERSION,
			seq: ++this.seq,
			sessionId: this.sessionId,
			pid: process.pid,
			createdAt: Date.now(),
		} as PeerActivityEvent;
		const line = `${JSON.stringify(event)}\n`;
		try {
			assertPeerActivityPathSafe(this.cwd, this.path, this.activityHome);
			if (existsSync(this.path) && statSync(this.path).size > MAX_FILE_BYTES) {
				writeFileSync(this.path, line, { encoding: "utf8", mode: 0o600 });
				return;
			}
			appendFileSync(this.path, line, { encoding: "utf8", mode: 0o600 });
		} catch {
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

	const pollFile = (file: string): void => {
		const path = join(dir, file);
		try {
			assertPeerActivityPathSafe(options.cwd, path, options.activityHome);
		} catch {
			return;
		}
		let stats;
		try {
			stats = statSync(path);
		} catch {
			return;
		}
		if (!stats.isFile()) return;
		let cursor = cursors.get(file);
		if (!cursor) {
			const recent = Date.now() - stats.mtimeMs <= initialReplayMs;
			const offset = recent ? Math.max(0, stats.size - MAX_READ_BYTES) : stats.size;
			cursor = {
				offset,
				partial: "",
				skipLeadingPartial: recent && offset > 0,
			};
			cursors.set(file, cursor);
		}
		if (stats.size < cursor.offset) {
			cursor.offset = 0;
			cursor.partial = "";
			cursor.skipLeadingPartial = false;
		}
		if (stats.size === cursor.offset) return;

		const available = Math.min(stats.size - cursor.offset, MAX_READ_BYTES);
		if (stats.size - cursor.offset > MAX_READ_BYTES) {
			cursor.offset = stats.size - MAX_READ_BYTES;
			cursor.partial = "";
			cursor.skipLeadingPartial = true;
		}
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(available);
			const read = readSync(fd, buffer, 0, available, cursor.offset);
			// A read can land in the middle of a multi-byte UTF-8 sequence. Hold
			// back the incomplete trailing bytes (do not advance the byte offset
			// past them) so the next poll re-reads them from the char boundary.
			const decodedBytes = buffer.subarray(0, read);
			const utf8Tail = incompleteUtf8TailLength(decodedBytes);
			cursor.offset += read - utf8Tail;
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
		if (!existsSync(dir)) return;
		let files: string[];
		try {
			files = readdirSync(dir)
				.filter((name) => /^[0-9a-f-]{16,64}\.jsonl$/i.test(name))
				.slice(0, 64);
		} catch {
			return;
		}
		for (const file of files) pollFile(file);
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
