// act/store.ts — durable Act store, reusing Svelka's existing persistence
// conventions (no database, no framework):
//   • project keying:   ~/.svelka/projects/<base64url-sha256(cwd)>/acts/<id>/
//   • append-only log:  events.jsonl   (O_APPEND appendFileSync — atomic append)
//   • snapshot:         act.json       (tmp + rename — atomic replace)
// This mirrors session/jsonl-store.ts (append) and continuation/persistence.ts
// (project keying + snapshot), so the durability story is identical to what the
// repo already relies on.
//
// Durability model:
//   - Every committed operation appends ONE event to events.jsonl, then rewrites
//     the snapshot atomically. The append is the source of truth; the snapshot is
//     a fast-read materialization derivable from the log.
//   - reopen() rebuilds the snapshot from the log, so a crash between the append
//     and the snapshot rewrite recovers the LAST COMMITTED EVENT (the log wins).
//   - Terminal Acts reject further transitions (via the pure authority).
//   - Malformed/truncated log lines are rejected safely: reopen never fabricates
//     a valid Act from a corrupt tail (documented rule below).

import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { withDirLock } from "../utils/dir-lock.ts";
import {
	type Act,
	type ActEvent,
	type ActEventType,
	type CloseActInput,
	type OpenActInput,
	ACT_VERSION,
	isTerminalStatus,
} from "./types.ts";
import { canTransition, resolveCloseTarget } from "./transitions.ts";

/** Raised for illegal transitions and corrupt/misused persistence. */
export class ActStoreError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ActStoreError";
	}
}

/**
 * Raised when an optimistic-concurrency (compare-and-swap) commit is refused
 * because the caller's expected version (cursor/generation) is behind the
 * committed one. This is the local stale-worker guard (V1): an Attempt that
 * reasoned from an older Execution version must not blindly overwrite newer
 * committed state. Distinct from ActStoreError so callers can reconcile (drop
 * the stale Attempt, re-read, retry) rather than treat it as corruption.
 */
export class ActStaleError extends ActStoreError {
	constructor(
		readonly expected: number,
		readonly actual: number,
	) {
		super(`stale act commit: expected version ${expected}, current is ${actual}`);
		this.name = "ActStaleError";
	}
}

/** base64url(sha256(cwd)).slice(0,32) — identical keying to continuation/workstate. */
function projectKey(cwd: string): string {
	return createHash("sha256").update(cwd).digest("base64url").slice(0, 32);
}

function actDir(cwd: string, id: string, home: string): string {
	return join(home, ".svelka", "projects", projectKey(cwd), "acts", id);
}

function logPath(dir: string): string {
	return join(dir, "events.jsonl");
}

function snapshotPath(dir: string): string {
	return join(dir, "act.json");
}

interface LogStatStamp {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}

interface CachedActState {
	act: Act;
	logStat: LogStatStamp;
}

const MAX_ACT_CACHE_ENTRIES = 256;
const actStateCache = new Map<string, CachedActState>();

function logStatStamp(path: string): LogStatStamp | null {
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

function logStatMatches(a: LogStatStamp, b: LogStatStamp): boolean {
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs
	);
}

function cloneAct(act: Act): Act {
	return {
		...act,
		inputs: { ...act.inputs },
		evidence: [...act.evidence],
	};
}

function setActCache(dir: string, state: CachedActState): void {
	if (actStateCache.has(dir)) {
		actStateCache.delete(dir);
	} else if (actStateCache.size >= MAX_ACT_CACHE_ENTRIES) {
		const oldest = actStateCache.keys().next().value;
		if (oldest !== undefined) actStateCache.delete(oldest);
	}
	actStateCache.set(dir, state);
}

function readSnapshotFast(dir: string, id: string): Act | null {
	try {
		const raw = readFileSync(snapshotPath(dir), "utf8");
		const parsed = JSON.parse(raw) as Act;
		if (!parsed || typeof parsed !== "object" || parsed.version !== ACT_VERSION || parsed.id !== id) {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

/** Atomic file replace: tmp write + rename (same convention as jsonl-store). */
function atomicWrite(path: string, content: string): void {
	const tmp = `${path}.tmp.${process.pid}`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, path);
	chmodSync(path, 0o600);
}

/** Append ONE event line (O_APPEND is atomic on POSIX). Source of truth. */
function appendEvent(dir: string, event: ActEvent): LogStatStamp {
	const path = logPath(dir);
	const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT;
	const fd = openSync(path, flags, 0o600);
	try {
		const payload = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
		let offset = 0;
		while (offset < payload.length) {
			const written = writeSync(fd, payload, offset, payload.length - offset);
			if (written <= 0) throw new Error(`short write on ${path}`);
			offset += written;
		}
		const st = fstatSync(fd, { bigint: true });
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

/** Write the materialized snapshot atomically. Derivable from the log. */
function writeSnapshot(dir: string, act: Act): void {
	atomicWrite(snapshotPath(dir), `${JSON.stringify(act)}\n`);
}

/**
 * Read + validate the append-only log. Returns the parsed events in order.
 *
 * CORRUPTION RULE (documented, tested): a trailing malformed/truncated line —
 * the classic "crashed mid-append" case — is DROPPED (a partial last line was
 * never a committed event). A malformed line in the INTERIOR, or a broken seq
 * chain (non-1-based / non-contiguous / non-increasing), is a real corruption
 * and throws ActStoreError. reopen() never fabricates a valid Act from a corrupt
 * history; it recovers the last CONTIGUOUS committed prefix or rejects.
 */
function readLog(dir: string): ActEvent[] {
	const path = logPath(dir);
	if (!existsSync(path)) {
		throw new ActStoreError(`no act log at ${path}`);
	}
	const raw = readFileSync(path, "utf8");
	const lines = raw.split("\n");
	// A well-formed file ends with a newline, so the final split element is "".
	const trailingEmpty = lines.length > 0 && lines[lines.length - 1] === "";
	if (trailingEmpty) lines.pop();

	const events: ActEvent[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const isLast = i === lines.length - 1;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// A malformed FINAL line with no trailing newline = a torn last append.
			// Drop it (never committed). Anywhere else = interior corruption.
			if (isLast && !trailingEmpty) break;
			throw new ActStoreError(`corrupt act log: unparseable line ${i + 1}`);
		}
		if (!isActEvent(parsed)) {
			if (isLast && !trailingEmpty) break;
			throw new ActStoreError(`corrupt act log: invalid event at line ${i + 1}`);
		}
		events.push(parsed);
	}

	// Validate the seq chain: 1-based, contiguous, strictly increasing.
	for (let n = 0; n < events.length; n++) {
		if (events[n]!.seq !== n + 1) {
			throw new ActStoreError(
				`corrupt act log: seq gap at index ${n} (got ${events[n]!.seq}, want ${n + 1})`,
			);
		}
	}
	if (events.length === 0 || events[0]!.type !== "open") {
		throw new ActStoreError("corrupt act log: missing leading open event");
	}
	return events;
}

function isActEvent(x: unknown): x is ActEvent {
	if (!x || typeof x !== "object") return false;
	const e = x as Record<string, unknown>;
	return (
		typeof e.actId === "string" &&
		typeof e.seq === "number" &&
		Number.isInteger(e.seq) &&
		typeof e.type === "string" &&
		typeof e.at === "number"
	);
}

/** Rebuild the materialized Act snapshot purely from its event log. */
function rebuild(events: ActEvent[]): Act {
	const open = events[0]!;
	const payload = (open.payload ?? {}) as Record<string, unknown>;
	const act: Act = {
		version: ACT_VERSION,
		id: open.actId,
		sessionId: typeof payload.sessionId === "string" ? payload.sessionId : "",
		parent: typeof payload.parent === "string" ? payload.parent : null,
		status: "running",
		cursor: 0,
		inputs: { goal: typeof payload.goal === "string" ? payload.goal : "" },
		outcome: null,
		evidence: [],
		createdAt: open.at,
		updatedAt: open.at,
		terminalAt: null,
	};
	for (const ev of events) {
		applyEvent(act, ev);
	}
	return act;
}

/** Fold one event into the snapshot (deterministic replay). */
function applyEvent(act: Act, ev: ActEvent): void {
	act.cursor = ev.seq;
	act.updatedAt = ev.at;
	switch (ev.type) {
		case "open":
			act.status = "running";
			break;
		case "record":
			act.status = "running";
			break;
		case "suspend":
			act.status = "suspended";
			break;
		case "resume":
			act.status = "running";
			break;
		case "cancel":
			act.status = "cancelled";
			act.terminalAt = ev.at;
			break;
		case "close": {
			const p = (ev.payload ?? {}) as { status?: string; outcome?: string; evidence?: string[] };
			act.status = (p.status as Act["status"]) ?? "failed";
			act.outcome = (p.outcome as Act["outcome"]) ?? null;
			act.evidence = Array.isArray(p.evidence) ? p.evidence : [];
			act.terminalAt = ev.at;
			break;
		}
	}
}

/**
 * ActStore — the durable persistence + lifecycle API for M1.
 *
 * Each instance is bound to a (cwd, home) project scope. Operations are
 * synchronous and durable-on-return: the event is appended (source of truth)
 * then the snapshot is atomically rewritten. All legality checks route through
 * the pure transition authority.
 */
export class ActStore {
	constructor(
		private readonly cwd: string,
		private readonly home: string = homedir(),
	) {}

	private dirFor(id: string): string {
		return actDir(this.cwd, id, this.home);
	}

	/** True iff an Act with this id has a durable log. */
	exists(id: string): boolean {
		return existsSync(logPath(this.dirFor(id)));
	}

	/**
	 * Read-only lookup: the most recently created Act for a session in this
	 * project, or null when none exists (legacy sessions predating Act). Used by
	 * the M4 continuation policy to read AUTHORITATIVE Act completion truth. Pure
	 * read — scans the project's acts/ dir, reopens candidates, and returns the
	 * newest by createdAt whose sessionId matches. Best-effort: a corrupt or
	 * unreadable entry is skipped, never fabricated.
	 */
	latestForSession(sessionId: string): Act | null {
		const base = join(
			this.home,
			".svelka",
			"projects",
			projectKey(this.cwd),
			"acts",
		);
		let ids: string[];
		try {
			ids = readdirSync(base);
		} catch {
			return null; // no acts dir yet
		}
		let bestId: string | null = null;
		let bestCreatedAt = -Infinity;
		const fallbackIds: string[] = [];
		for (const id of ids) {
			const dir = this.dirFor(id);
			const snap = readSnapshotFast(dir, id);
			if (snap) {
				if (snap.sessionId !== sessionId) continue;
				if (
					bestId === null ||
					snap.createdAt > bestCreatedAt ||
					(snap.createdAt === bestCreatedAt && id > bestId)
				) {
					bestId = id;
					bestCreatedAt = snap.createdAt;
				}
			} else {
				fallbackIds.push(id);
			}
		}
		let best: Act | null = null;
		if (bestId !== null) {
			try {
				best = this.reopen(bestId);
			} catch {
				best = null;
			}
		}
		for (const id of fallbackIds) {
			try {
				const act = this.reopen(id);
				if (act.sessionId !== sessionId) continue;
				if (
					best === null ||
					act.createdAt > best.createdAt ||
					(act.createdAt === best.createdAt && act.id > best.id)
				) {
					best = act;
				}
			} catch {
				/* skip corrupt/unreadable entry */
			}
		}
		return best;
	}

	/**
	 * All durable child Acts of a parent (V2 delegation). Scans the project's
	 * acts/ dir and returns every Act whose `parent` equals parentId, ordered
	 * deterministically (createdAt, then id). Best-effort: corrupt/unreadable
	 * entries are skipped. Pure read — the parent/child edge is durable in each
	 * child's open event, so it survives parent/child model stops and restart.
	 */
	listChildren(parentId: string): Act[] {
		const base = join(
			this.home,
			".svelka",
			"projects",
			projectKey(this.cwd),
			"acts",
		);
		let ids: string[];
		try {
			ids = readdirSync(base);
		} catch {
			return [];
		}
		const children: Act[] = [];
		for (const id of ids) {
			try {
				const snap = readSnapshotFast(this.dirFor(id), id);
				if (snap && snap.parent !== parentId) continue;
				const act = this.reopen(id);
				if (act.parent === parentId) children.push(act);
			} catch {
				/* skip corrupt/unreadable entry */
			}
		}
		children.sort((a, b) =>
			a.createdAt !== b.createdAt
				? a.createdAt - b.createdAt
				: a.id < b.id
					? -1
					: a.id > b.id
						? 1
						: 0,
		);
		return children;
	}

	/** Open a NEW Act. Fails if the id already exists (no silent history reuse). */
	open(input: OpenActInput): Act {
		const id = input.id ?? randomUUID();
		const dir = this.dirFor(id);
		if (existsSync(logPath(dir))) {
			throw new ActStoreError(`act ${id} already exists`);
		}
		mkdirSync(dir, { recursive: true });
		const now = Date.now();
		const event: ActEvent = {
			actId: id,
			seq: 1,
			type: "open",
			at: now,
			payload: {
				sessionId: input.sessionId,
				parent: input.parent ?? null,
				goal: input.goal,
			},
		};
		const logStat = appendEvent(dir, event);
		const act = rebuild([event]);
		writeSnapshot(dir, act);
		setActCache(dir, { act: cloneAct(act), logStat });
		return act;
	}

	/** Return a read-only copy of the append-only Act log for recovery/audit consumers. */
	events(id: string): ActEvent[] {
		return readLog(this.dirFor(id)).map((event) => ({ ...event }));
	}

	/** Reopen an Act from disk by replaying its log (crash-safe recovery). */
	reopen(id: string): Act {
		const dir = this.dirFor(id);
		const logStat = logStatStamp(logPath(dir));
		if (logStat) {
			const cached = actStateCache.get(dir);
			if (cached && cached.act.id === id && logStatMatches(cached.logStat, logStat) && existsSync(snapshotPath(dir))) {
				return cloneAct(cached.act);
			}
		}
		const events = readLog(dir);
		if (events[0]!.actId !== id) {
			throw new ActStoreError(`act log id mismatch: ${events[0]!.actId} != ${id}`);
		}
		const act = rebuild(events);
		// Re-materialize the snapshot so a crash between append and snapshot is healed.
		writeSnapshot(dir, act);
		const postStat = logStatStamp(logPath(dir));
		if (postStat) {
			setActCache(dir, { act: cloneAct(act), logStat: postStat });
		}
		return act;
	}

	/**
	 * Shared commit path: OPTIONAL compare-and-swap, legality-check, append one
	 * event, rewrite snapshot.
	 *
	 * expectedCursor (optimistic concurrency, V1): when provided, the commit is
	 * refused with ActStaleError unless it equals the current committed cursor.
	 * This is the local stale-worker guard — an Attempt reasoning from version N
	 * cannot commit once another transition advanced the Execution to N+1. When
	 * omitted the behavior is exactly as before (backward compatible: existing
	 * callers and the write-side mirror are unaffected).
	 *
	 * ATOMICITY: the read (readLog/rebuild), the expectedCursor compare, and the
	 * append+snapshot write are one atomic unit via withDirLock, scoped to this
	 * Act's own directory. Without this, two commits racing on the SAME actId
	 * (e.g. two processes/workers both holding the correct expectedCursor because
	 * both read the log before either appended) can both pass the CAS check and
	 * both append an event claiming the same `seq`, corrupting the log: reopen()
	 * then throws "seq gap" forever after, permanently bricking the Act (proven by
	 * a two-real-process reproduction; the CAS compare alone does not prevent it,
	 * it only narrows the window). The lock makes expectedCursor's "local
	 * stale-worker guard" claim actually true across processes, not just within
	 * one.
	 */
	private commit(
		id: string,
		type: ActEventType,
		op: Parameters<typeof canTransition>[1],
		payload: unknown,
		closeTo?: Act["status"],
		expectedCursor?: number,
	): Act {
		const dir = this.dirFor(id);
		return withDirLock(join(dir, ".commit.lock"), () => {
			const logStat = logStatStamp(logPath(dir));
			const cached = logStat ? actStateCache.get(dir) : undefined;
			let current: Act;
			if (cached && logStat && cached.act.id === id && logStatMatches(cached.logStat, logStat)) {
				current = cloneAct(cached.act);
			} else {
				const events = readLog(dir);
				if (events[0]!.actId !== id) {
					throw new ActStoreError(`act log id mismatch: ${events[0]!.actId} != ${id}`);
				}
				current = rebuild(events);
			}
			if (expectedCursor !== undefined && current.cursor !== expectedCursor) {
				throw new ActStaleError(expectedCursor, current.cursor);
			}
			const check = canTransition(current.status, op, closeTo);
			if (!check.ok) {
				throw new ActStoreError(`illegal ${op} on act ${id}: ${check.reason}`);
			}
			const event: ActEvent = {
				actId: id,
				seq: current.cursor + 1,
				type,
				at: Date.now(),
				payload,
			};
			const postStat = appendEvent(dir, event);
			const next = cloneAct(current);
			applyEvent(next, event);
			writeSnapshot(dir, next);
			setActCache(dir, { act: cloneAct(next), logStat: postStat });
			return next;
		});
	}

	/** Append a work event (only on a running Act). Optional CAS via expectedCursor. */
	record(id: string, payload?: unknown, expectedCursor?: number): Act {
		return this.commit(id, "record", "record", payload, undefined, expectedCursor);
	}

	/** Durably park a running Act. Optional CAS via expectedCursor. */
	suspend(id: string, reason?: string, expectedCursor?: number): Act {
		return this.commit(id, "suspend", "suspend", { reason: reason ?? null }, undefined, expectedCursor);
	}

	/** Return a suspended Act to running. Optional CAS via expectedCursor. */
	resume(id: string, expectedCursor?: number): Act {
		return this.commit(id, "resume", "resume", null, undefined, expectedCursor);
	}

	/** Cancel a non-terminal Act. Optional CAS via expectedCursor. */
	cancel(id: string, reason?: string, expectedCursor?: number): Act {
		return this.commit(id, "cancel", "cancel", { reason: reason ?? null }, "cancelled", expectedCursor);
	}

	/**
	 * Close an Act into a terminal outcome. VERIFIED requires non-empty evidence
	 * (enforced by the transition authority). Closing an already-terminal Act is
	 * rejected — double-close cannot silently rewrite history.
	 */
	close(id: string, input: CloseActInput, expectedCursor?: number): Act {
		const target = resolveCloseTarget(input);
		if (!target.ok) {
			throw new ActStoreError(`illegal close on act ${id}: ${target.reason}`);
		}
		return this.commit(
			id,
			"close",
			"close",
			{ outcome: input.outcome, evidence: input.evidence ?? [], status: target.status },
			target.status,
			expectedCursor,
		);
	}
}

/** True iff a status is terminal (re-export for consumers). */
export { isTerminalStatus };
