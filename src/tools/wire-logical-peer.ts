// Logical peer identity, separated from session/connection identity.
//
// Gap found in the forensic pass: `ensureRegisteredWireIdentity(relay,
// {preferFresh:true})` mints a brand-new, UNRELATED hex id every process
// launch. The relay has no concept that two different hex ids might be the
// SAME intended agent, so "every active session of agent B sees an inbound
// message" was structurally impossible: the relay only knows about
// individual, disposable session ids.
//
// This module keeps that per-process session id (still relay-registered,
// still individually addressable, still the right thing for the CURRENT
// deployment's identity churn story), but adds a THIRD, logical layer on top:
// a stable name (default: SVELKA_WIRE_NAME, e.g. "svelka", "claude")
// that many live session ids can share. A local, home-directory-scoped
// registry (NOT relay-side: every Wire peer in the live deployment this was
// verified against is a same-machine process behind one loopback relay, so a
// local shared file is a valid, low-risk source of truth for "which sessions
// of this logical peer are alive right now") tracks live sessions per logical
// peer, pruned by PID liveness exactly like svelka-lock's stale-lock takeover.
//
// A message addressed to a logical peer is fanned out by the SENDER (see
// wire-fanout.ts) to every session currently live in that peer's registry,
// using the existing relay primitive (send-to-a-specific-hex-id) unchanged.
// This deliberately avoids a relay-side broadcast-to-all-connections change:
// it reaches full contract compliance for the verified single-machine
// deployment without touching code every other live peer process depends on.
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { runtimeHome } from "../profile/runtime.ts";
import { toHttpRelay } from "./wire-relay-config.ts";

export interface LogicalPeerSession {
	logicalPeerId: string;
	sessionId: string;
	pid: number;
	relay: string;
	registeredAt: number;
	updatedAt: number;
	/** System boot identifier captured at registration. A PID is only ever the
	 *  same process WITHIN one boot: across a reboot the OS reassigns old PIDs to
	 *  unrelated processes (corespeechd, assistantd...), and `kill(pid,0)` then
	 *  reports those stale records as live, so fanout delivers to a dead agent and
	 *  the relay queues messages that never arrive. A record whose bootId differs
	 *  from the current boot is therefore dead regardless of PID liveness. Absent
	 *  on records written before this field existed; those fall back to PID-only. */
	bootId?: string;
	/** Process birth identity catches PID reuse within the same boot. */
	processStart?: string;
	active?: boolean;
}

/** Epoch-second string of the current system boot, cached per process. Empty
 *  when it cannot be read (then liveness degrades to the old PID-only check). */
let cachedBootId: string | null = null;
function currentBootId(): string {
	if (cachedBootId !== null) return cachedBootId;
	try {
		if (process.platform === "darwin") {
			// `kern.boottime` → "{ sec = 1790000000, usec = 123 } ..."
			const out = execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 2000 });
			cachedBootId = out.match(/sec\s*=\s*(\d+)/)?.[1] ?? "";
		} else {
			// Linux: /proc/stat "btime <epoch-seconds>".
			const out = readFileSync("/proc/stat", "utf8");
			cachedBootId = out.match(/^btime\s+(\d+)/m)?.[1] ?? "";
		}
	} catch {
		cachedBootId = "";
	}
	return cachedBootId;
}

function registryDir(home: string = runtimeHome()): string {
	return join(home, ".svelka", "wire-logical-peers");
}

function sessionPath(home: string, logicalPeerId: string, sessionId: string): string {
 if (![logicalPeerId, sessionId].every((value) => /^[A-Za-z0-9._-]+$/.test(value))) {
  throw new Error("Invalid logical peer or session identity");
 }
 return join(registryDir(home), `${logicalPeerId}__${sessionId}.json`);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const alive = (err as { code?: string }).code === "EPERM";
		if (!alive) processStartCache.delete(pid);
		return alive;
	}
}

/** A registered session is alive only if its PID is alive AND it was registered
 *  in the current boot. The bootId guard catches cross-reboot PID reuse, which
 *  PID-only liveness silently treats as live. Records with no bootId predate the
 *  field and fall back to PID-only so an upgrade never prunes a genuine session. */
let ownProcessStart = "";

const PROCESS_START_CACHE_MAX = 1024;
const PROCESS_START_TTL_MS = 5000;
const processStartCache = new Map<number, { start: string; cachedAt: number }>();

const DIR_CACHE_TTL_MS = 2000;
const DIR_CACHE_MAX = 64;
interface DirCacheEntry {
	mtimeMs: number;
	cachedAt: number;
	entries: Array<{ name: string; record: LogicalPeerSession }>;
}
const dirCache = new Map<string, DirCacheEntry>();

function readDirEntries(
	dir: string,
): Array<{ name: string; record: LogicalPeerSession }> {
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(dir);
	} catch {
		dirCache.delete(dir);
		return [];
	}
	const now = Date.now();
	const cached = dirCache.get(dir);
	if (
		cached &&
		cached.mtimeMs === stat.mtimeMs &&
		now - cached.cachedAt < DIR_CACHE_TTL_MS
	) {
		return cached.entries;
	}
	const entries: Array<{ name: string; record: LogicalPeerSession }> = [];
	try {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const record = JSON.parse(
					readFileSync(join(dir, name), "utf8"),
				) as LogicalPeerSession;
				entries.push({ name, record });
			} catch {
				/* concurrent or malformed registry entry */
			}
		}
	} catch {
		dirCache.delete(dir);
		return [];
	}
	if (dirCache.size >= DIR_CACHE_MAX) {
		const oldest = dirCache.keys().next().value;
		if (oldest !== undefined) dirCache.delete(oldest);
	}
	dirCache.delete(dir);
	dirCache.set(dir, { mtimeMs: stat.mtimeMs, cachedAt: now, entries });
	return entries;
}

function getCachedProcessStart(pid: number, now: number): string | undefined {
	if (pid === process.pid && ownProcessStart) return ownProcessStart;
	const cached = processStartCache.get(pid);
	if (cached && now - cached.cachedAt < PROCESS_START_TTL_MS) {
		return cached.start;
	}
	return undefined;
}

function setCachedProcessStart(pid: number, start: string, now: number): void {
	if (processStartCache.size >= PROCESS_START_CACHE_MAX) {
		const oldest = processStartCache.keys().next().value;
		if (oldest !== undefined) processStartCache.delete(oldest);
	}
	processStartCache.delete(pid);
	processStartCache.set(pid, { start, cachedAt: now });
}

export async function primeOwnProcessStart(): Promise<void> {
	if (ownProcessStart) return;
	try {
		const { stdout } = await promisify(execFile)(
			"ps",
			["-p", String(process.pid), "-o", "lstart="],
			{ encoding: "utf8", timeout: 1000 },
		);
		ownProcessStart = stdout.trim();
	} catch {
		return;
	}
}

function processStart(pid: number): string {
	const now = Date.now();
	const cached = getCachedProcessStart(pid, now);
	if (cached !== undefined) return cached;
	try {
		const start = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
			encoding: "utf8",
			timeout: 1000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (pid === process.pid) ownProcessStart = start;
		if (start) setCachedProcessStart(pid, start, now);
		return start;
	} catch {
		return "";
	}
}

function batchProcessStarts(pids: number[]): Map<number, string> {
	const result = new Map<number, string>();
	if (pids.length === 0) return result;
	const now = Date.now();
	const cold: number[] = [];
	for (const pid of pids) {
		if (result.has(pid)) continue;
		const cached = getCachedProcessStart(pid, now);
		if (cached !== undefined) {
			result.set(pid, cached);
		} else {
			result.set(pid, "");
			cold.push(pid);
		}
	}
	if (cold.length === 0) return result;
	for (let offset = 0; offset < cold.length; offset += 128) {
		const chunk = cold.slice(offset, offset + 128);
		try {
			const out = execFileSync(
				"ps",
				["-p", chunk.join(","), "-o", "pid=,lstart="],
				{ encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] },
			);
			for (const line of out.split("\n")) {
				const m = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
				if (!m) continue;
				const pid = Number.parseInt(m[1]!, 10);
				const start = m[2]!;
				result.set(pid, start);
				if (pid === process.pid) ownProcessStart = start;
				setCachedProcessStart(pid, start, now);
			}
		} catch {
			for (const pid of chunk) {
				result.set(pid, processStart(pid));
			}
		}
	}
	return result;
}

function isRecordBaseAlive(record: LogicalPeerSession): boolean {
	if (record.active === false) return false;
	if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return false;
	if (!pidAlive(record.pid)) return false;
	if (record.bootId) {
		const boot = currentBootId();
		if (boot && record.bootId !== boot) return false;
	}
	return true;
}

/**
 * Register (or refresh) this process's session under a logical peer name.
 * Idempotent: safe to call repeatedly (e.g. as a heartbeat) to keep
 * `updatedAt` fresh so other sessions can distinguish "still alive" from
 * "process exited without cleanup".
 */
export function registerLogicalPeerSession(
	logicalPeerId: string,
	sessionId: string,
	relay: string,
	opts?: { pid?: number; home?: string },
): void {
	const home = opts?.home ?? runtimeHome();
	mkdirSync(registryDir(home), { recursive: true, mode: 0o700 });
	const now = Date.now();
	const path = sessionPath(home, logicalPeerId, sessionId);
	let registeredAt = now;
	try {
		const existing = JSON.parse(readFileSync(path, "utf8")) as LogicalPeerSession;
		if (existing.registeredAt) registeredAt = existing.registeredAt;
	} catch {
		/* first registration */
	}
	const record: LogicalPeerSession = {
		logicalPeerId,
		sessionId,
		pid: opts?.pid ?? process.pid,
		relay,
		registeredAt,
		updatedAt: now,
		bootId: currentBootId(),
		processStart: processStart(opts?.pid ?? process.pid) || undefined,
		active: true,
	};
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
	renameSync(tmp, path);
	dirCache.delete(registryDir(home));
}

/** Explicit cleanup on graceful shutdown. Best-effort: a missing file is not
 *  an error (the process may never have registered, or another cleanup
 *  already ran). */
export function unregisterLogicalPeerSession(
	logicalPeerId: string,
	sessionId: string,
	home: string = runtimeHome(),
): void {
	try {
		const path = sessionPath(home, logicalPeerId, sessionId);
		const record = JSON.parse(readFileSync(path, "utf8")) as LogicalPeerSession;
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(
			tmp,
			JSON.stringify({ ...record, active: false, updatedAt: Date.now() }),
			{ mode: 0o600 },
		);
		renameSync(tmp, path);
		dirCache.delete(registryDir(home));
	} catch {
		/* already gone */
	}
}

/** Live sessions currently registered for a logical peer, pruning any whose
 *  owning PID is no longer alive (mirrors svelka-lock's stale-lock prune). */
export function listLiveLogicalPeerSessions(
	logicalPeerId: string,
	home: string = runtimeHome(),
): LogicalPeerSession[] {
	const entries = readDirEntries(registryDir(home));
	if (entries.length === 0) return [];
	const prefix = `${logicalPeerId}__`;
	const candidates: LogicalPeerSession[] = [];
	const pids: number[] = [];
	for (const { name, record } of entries) {
		if (!name.startsWith(prefix)) continue;
		if (!isRecordBaseAlive(record)) continue;
		candidates.push(record);
		if (record.processStart) pids.push(record.pid);
	}
	if (candidates.length === 0) return [];
	const starts = batchProcessStarts(pids);
	const live: LogicalPeerSession[] = [];
	for (const record of candidates) {
		if (record.processStart && starts.get(record.pid) !== record.processStart) {
			continue;
		}
		live.push(record);
	}
	return live;
}

/** Default logical peer id for THIS process: SVELKA_WIRE_NAME when set
 *  (mirrors wireIdentityName()'s own precedence), else a stable per-cwd name
 *  ("svelka-<workspace>") that does NOT include the pid: the whole point of
 *  a logical id is that it stays the same across process restarts, unlike
 *  wireIdentityName()'s per-process default. */
export function defaultLogicalPeerId(cwd: string = process.cwd()): string {
	const raw = process.env.SVELKA_WIRE_NAME?.trim();
	if (raw) {
		const clean = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
		if (clean) return clean;
	}
	const leaf = cwd.split(/[/\\]/).filter(Boolean).pop() ?? "";
	const clean = leaf.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
	return `svelka-${clean || "root"}`;
}

/** Undefined means a legacy/external peer has no local ownership record.
 * A dead record is retained here so every directory consumer rejects it. */
export function isKnownLogicalPeerAlive(
	sessionId: string,
	relay: string,
	home: string = runtimeHome(),
): boolean | undefined {
	const entries = readDirEntries(registryDir(home));
	if (entries.length === 0) return undefined;
	const canonical = toHttpRelay(relay);
	let matched = false;
	const candidates: LogicalPeerSession[] = [];
	const pids: number[] = [];
	for (const { record } of entries) {
		if (record.sessionId !== sessionId || toHttpRelay(record.relay) !== canonical) {
			continue;
		}
		matched = true;
		if (!isRecordBaseAlive(record)) continue;
		if (!record.processStart) return true;
		candidates.push(record);
		pids.push(record.pid);
	}
	if (!matched) return undefined;
	if (candidates.length === 0) return false;
	const starts = batchProcessStarts(pids);
	for (const record of candidates) {
		if (starts.get(record.pid) === record.processStart) return true;
	}
	return false;
}

/** One indexed ownership observation per directory refresh, rather than a
 * full historical scan for every displayed peer. */
export function logicalPeerLivenessSnapshot(
	relay: string,
	home: string = runtimeHome(),
): Map<string, boolean> {
	const result = new Map<string, boolean>();
	const entries = readDirEntries(registryDir(home));
	if (entries.length === 0) return result;
	const canonical = toHttpRelay(relay);
	const candidates: LogicalPeerSession[] = [];
	const pids: number[] = [];
	for (const { record } of entries) {
		if (!record.sessionId || toHttpRelay(record.relay) !== canonical) continue;
		if (!isRecordBaseAlive(record)) {
			if (!result.has(record.sessionId)) result.set(record.sessionId, false);
			continue;
		}
		if (!record.processStart) {
			result.set(record.sessionId, true);
			continue;
		}
		candidates.push(record);
		pids.push(record.pid);
	}
	if (candidates.length > 0) {
		const starts = batchProcessStarts(pids);
		for (const record of candidates) {
			const alive = starts.get(record.pid) === record.processStart;
			result.set(record.sessionId, Boolean(result.get(record.sessionId)) || alive);
		}
	}
	return result;
}
