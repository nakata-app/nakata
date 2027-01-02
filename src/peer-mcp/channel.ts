import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { peerRepoScopeKey } from "../peer-activity/bus.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import { safeId, safePath, validPayload } from "./bridge-validation.ts";

const VERSION = 1;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_RECORD_BYTES = 32 * 1024;
const MAX_MESSAGE_CHARS = 12_000;
const MAX_REPLY_CHARS = 24_000;
const PEER_LIVE_MS = 12_000;
export const PEER_CLIENT_AWAKE_MS = 15_000;
const HEARTBEAT_MS = 2_000;
const CLIENT_SEEN_FLUSH_INTERVAL_MS = 1_000;
const DEFAULT_POLL_MS = 350;
const INITIAL_REPLY_REPLAY_MS = 60_000;

export interface PeerChannelPeer {
	v: 1;
	peerId: string;
	actor: string;
	sessionId: string;
	pid: number;
	cwd: string;
	branch: string | null;
	updatedAt: number;
	clientSeenAt: number;
}

export interface PeerOperatorMessage {
	v: 1;
	id: string;
	peerId: string;
	text: string;
	createdAt: number;
}

export interface PeerOperatorReply {
	v: 1;
	messageId: string;
	peerId: string;
	actor: string;
	text: string;
	isError: boolean;
	createdAt: number;
}

export interface RegisterPeerChannelOptions {
	cwd: string;
	peerId: string;
	actor: string;
	sessionId: string;
	branch: string | null;
	channelHome?: string;
}

function channelRoot(cwd: string, channelHome?: string): string {
	const selected = channelHome ?? join(resolveNakataStateDir(homedir()), "peer-channel");
	if (!safePath(selected)) throw new Error("invalid peer channel home");
	const home = resolve(selected);
	return join(home, peerRepoScopeKey(cwd));
}

function assertSafePath(path: string, label = "peer channel"): void {
	assertNoSymlinkAncestors(path, label);
	if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
		throw new Error(`${label} refuses symlink: ${path}`);
	}
}

function ensureDir(path: string): void {
	assertSafePath(path);
	mkdirSync(path, { recursive: true, mode: 0o700 });
	assertSafePath(path);
	const stats = lstatSync(path);
	if (!stats.isDirectory() || (stats.mode & 0o077) !== 0 || (process.getuid && stats.uid !== process.getuid())) throw new Error("peer channel directory must be private");
}

function validateId(value: string, label: string): string {
	const trimmed = value;
	if (!safeId(trimmed)) throw new Error(`invalid ${label}`);
	return trimmed;
}

function bounded(value: string, max: number): string {
	const text = value.replace(/\0/g, "").trim();
	return text.length <= max ? text : `${text.slice(0, max)}\n[truncated]`;
}

function processAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
const PEER_DIR_CACHE_TTL_MS = 2_000;
const peerDirCache = new Map<
	string,
	{ dirMtimeMs: number; checkedAt: number; records: Array<{ file: string; path: string; peer: PeerChannelPeer }> }
>();

function readJson<T>(path: string): T | null {
	try {
		assertSafePath(path);
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stats = fstatSync(fd);
			if (!stats.isFile() || stats.size > MAX_RECORD_BYTES || (stats.mode & 0o077) !== 0) return null;
			const want = Math.min(stats.size + 1, MAX_RECORD_BYTES + 1);
			const bytes = Buffer.allocUnsafe(want);
			let size = 0;
			while (size < bytes.length) {
				const count = readSync(fd, bytes, size, bytes.length - size, null);
				if (!count) break;
				size += count;
			}
			if (size > MAX_RECORD_BYTES) return null;
			const data: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"));
			return validPayload(data) ? data as T : null;
		} finally { closeSync(fd); }
	} catch {
		return null;
	}
}

function atomicWrite(path: string, value: unknown): void {
	assertSafePath(path);
	ensureDir(resolve(path, ".."));
	const temp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	assertSafePath(temp);
	try {
		writeFileSync(temp, JSON.stringify(value), {
			encoding: "utf8",
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temp, path);
	} finally {
		try {
			rmSync(temp, { force: true });
		} catch {
			// best effort
		}
	}
}

function peerDir(root: string): string {
	return join(root, "peers");
}

function inboxDir(root: string, peerId: string): string {
	return join(root, "inbox", validateId(peerId, "peer id"));
}

function replyDir(root: string): string {
	return join(root, "replies");
}

function peerPath(root: string, peerId: string): string {
	return join(peerDir(root), `${validateId(peerId, "peer id")}.json`);
}

function messagePath(root: string, peerId: string, messageId: string): string {
	return join(
		inboxDir(root, peerId),
		`${validateId(messageId, "message id")}.json`,
	);
}

function replyPath(root: string, messageId: string): string {
	return join(replyDir(root), `${validateId(messageId, "message id")}.json`);
}

function validPeer(value: unknown): value is PeerChannelPeer {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	return (
		row.v === VERSION &&
		typeof row.peerId === "string" &&
		SAFE_ID.test(row.peerId) &&
		typeof row.actor === "string" &&
		typeof row.sessionId === "string" &&
		typeof row.pid === "number" &&
		typeof row.cwd === "string" &&
		(row.branch === null || typeof row.branch === "string") &&
		typeof row.updatedAt === "number" &&
		typeof row.clientSeenAt === "number"
	);
}

function validMessage(value: unknown): value is PeerOperatorMessage {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	return (
		row.v === VERSION &&
		typeof row.id === "string" &&
		SAFE_ID.test(row.id) &&
		typeof row.peerId === "string" &&
		SAFE_ID.test(row.peerId) &&
		typeof row.text === "string" &&
		typeof row.createdAt === "number"
	);
}

function validReply(value: unknown): value is PeerOperatorReply {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	return (
		row.v === VERSION &&
		typeof row.messageId === "string" &&
		SAFE_ID.test(row.messageId) &&
		typeof row.peerId === "string" &&
		SAFE_ID.test(row.peerId) &&
		typeof row.actor === "string" &&
		typeof row.text === "string" &&
		typeof row.isError === "boolean" &&
		typeof row.createdAt === "number"
	);
}
export function peerClientAwake(
	peer: Pick<PeerChannelPeer, "clientSeenAt">,
	now = Date.now(),
): boolean {
	return peer.clientSeenAt > 0 && now - peer.clientSeenAt <= PEER_CLIENT_AWAKE_MS;
}

export function listPeerChannels(
	cwd: string,
	channelHome?: string,
): PeerChannelPeer[] {
	const root = channelRoot(cwd, channelHome);
	const dir = peerDir(root);
	let dirMtimeMs: number;
	try {
		assertSafePath(dir);
		dirMtimeMs = statSync(dir).mtimeMs;
	} catch {
		peerDirCache.delete(dir);
		return [];
	}
	const now = Date.now();
	let cached = peerDirCache.get(dir);
	if (!cached || cached.dirMtimeMs !== dirMtimeMs || now - cached.checkedAt >= PEER_DIR_CACHE_TTL_MS) {
		let files: string[] = [];
		try {
			files = readdirSync(dir).filter((name) => SAFE_ID.test(name.replace(/\.json$/, "")));
		} catch {
			peerDirCache.delete(dir);
			return [];
		}
		const records: Array<{ file: string; path: string; peer: PeerChannelPeer }> = [];
		for (const file of files.slice(0, 128)) {
			if (!file.endsWith(".json")) continue;
			const path = join(dir, file);
			const raw = readJson<unknown>(path);
			if (!validPeer(raw)) continue;
			records.push({ file, path, peer: raw });
		}
		cached = { dirMtimeMs, checkedAt: now, records };
		if (peerDirCache.size >= 128 && !peerDirCache.has(dir)) {
			const oldest = peerDirCache.keys().next().value;
			if (oldest !== undefined) peerDirCache.delete(oldest);
		}
		peerDirCache.set(dir, cached);
	}
	const peers: PeerChannelPeer[] = [];
	let removed = false;
	for (let i = cached.records.length - 1; i >= 0; i--) {
		const entry = cached.records[i]!;
		const raw = entry.peer;
		const live = now - raw.updatedAt <= PEER_LIVE_MS && processAlive(raw.pid);
		if (!live) {
			try {
				unlinkSync(entry.path);
			} catch {
				// best effort stale-registry cleanup
			}
			cached.records.splice(i, 1);
			removed = true;
			continue;
		}
		peers.push(raw);
	}
	if (removed) {
		try {
			cached.dirMtimeMs = statSync(dir).mtimeMs;
		} catch {
			peerDirCache.delete(dir);
		}
	}
	return peers.sort((a, b) => a.actor.localeCompare(b.actor));
}

export function resolvePeerChannel(
	cwd: string,
	target: string,
	channelHome?: string,
): PeerChannelPeer | null {
	const needle = target.trim().toLowerCase();
	if (!needle) return null;
	const peers = listPeerChannels(cwd, channelHome);
	const idExact = peers.find((peer) => peer.peerId.toLowerCase() === needle);
	if (idExact) return idExact;
	const actorExact = peers.filter(
		(peer) =>
			peer.actor.toLowerCase() === needle ||
			peer.actor.toLowerCase() === `chatgpt peer ${needle}`,
	);
	if (actorExact.length === 1) return actorExact[0]!;
	if (actorExact.length > 1) return null;
	const matches = peers.filter(
		(peer) =>
			peer.peerId.toLowerCase().startsWith(needle) ||
			peer.actor.toLowerCase().endsWith(` ${needle}`),
	);
	return matches.length === 1 ? matches[0]! : null;
}

export function sendPeerOperatorMessage(
	cwd: string,
	peerId: string,
	text: string,
	channelHome?: string,
): PeerOperatorMessage {
	const peer = listPeerChannels(cwd, channelHome).find((item) => item.peerId === peerId);
	if (!peer) throw new Error(`peer is not online: ${peerId}`);
	const root = channelRoot(cwd, channelHome);
	const id = `m-${Date.now().toString(36)}-${randomUUID().slice(0, 10)}`;
	const message: PeerOperatorMessage = {
		v: VERSION,
		id,
		peerId,
		text: bounded(text, MAX_MESSAGE_CHARS),
		createdAt: Date.now(),
	};
	const path = messagePath(root, peerId, id);
	ensureDir(inboxDir(root, peerId));
	assertSafePath(path);
	atomicWrite(path, message);
	return message;
}
export class PeerChannelEndpoint {
	private readonly root: string;
	private readonly recordPath: string;
	private readonly record: PeerChannelPeer;
	private timer: ReturnType<typeof setInterval> | null = null;
	private closed = false;
	private lastWrittenAt = 0;
	private lastWrittenClientSeenAt = 0;

	constructor(options: RegisterPeerChannelOptions) {
		const peerId = validateId(options.peerId, "peer id");
		this.root = channelRoot(options.cwd, options.channelHome);
		ensureDir(peerDir(this.root));
		ensureDir(inboxDir(this.root, peerId));
		ensureDir(replyDir(this.root));
		this.recordPath = peerPath(this.root, peerId);
		const existing = readJson<unknown>(this.recordPath);
		if (
			validPeer(existing) &&
			existing.sessionId !== options.sessionId &&
			Date.now() - existing.updatedAt <= PEER_LIVE_MS &&
			processAlive(existing.pid)
		) {
			throw new Error(
				`peer id '${peerId}' is already connected by ${existing.actor} (pid ${existing.pid})`,
			);
		}
		this.record = {
			v: VERSION,
			peerId,
			actor: bounded(options.actor, 120),
			sessionId: options.sessionId,
			pid: process.pid,
			cwd: options.cwd,
			branch: options.branch,
			updatedAt: Date.now(),
			clientSeenAt: 0,
		};
		this.writeHeartbeat();
		this.timer = setInterval(() => this.writeHeartbeat(), HEARTBEAT_MS);
		this.timer.unref?.();
	}

	markClientSeen(): void {
		if (this.closed) return;
		const now = Date.now();
		this.record.clientSeenAt = now;
		if (this.lastWrittenClientSeenAt === 0 || now - this.lastWrittenAt >= CLIENT_SEEN_FLUSH_INTERVAL_MS) {
			this.writeHeartbeat(now);
		}
	}

	private writeHeartbeat(now = Date.now()): void {
		if (this.closed) return;
		this.record.updatedAt = now;
		try {
			atomicWrite(this.recordPath, this.record);
			this.lastWrittenAt = now;
			this.lastWrittenClientSeenAt = this.record.clientSeenAt;
		} catch {
			// Presence is best effort. Inbox still works for an already-known peer.
		}
	}

	pendingMessages(limit = 20): PeerOperatorMessage[] {
		if (this.closed) return [];
		const dir = inboxDir(this.root, this.record.peerId);
		let files: string[] = [];
		try {
			assertSafePath(dir);
			files = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
		} catch {
			return [];
		}
		const out: PeerOperatorMessage[] = [];
		for (const file of files.slice(-Math.max(1, Math.min(limit * 4, 100)))) {
			const raw = readJson<unknown>(join(dir, file));
			if (!validMessage(raw) || raw.peerId !== this.record.peerId) continue;
			if (existsSync(replyPath(this.root, raw.id))) continue;
			out.push(raw);
			if (out.length >= limit) break;
		}
		return out.sort((a, b) => a.createdAt - b.createdAt);
	}

	reply(messageId: string, text: string, isError = false): PeerOperatorReply {
		const id = validateId(messageId, "message id");
		const message = readJson<unknown>(messagePath(this.root, this.record.peerId, id));
		if (!validMessage(message) || message.peerId !== this.record.peerId) {
			throw new Error(`unknown peer message: ${id}`);
		}
		const path = replyPath(this.root, id);
		const existing = readJson<unknown>(path);
		if (validReply(existing)) return existing;
		const reply: PeerOperatorReply = {
			v: VERSION,
			messageId: id,
			peerId: this.record.peerId,
			actor: this.record.actor,
			text: bounded(text, MAX_REPLY_CHARS),
			isError,
			createdAt: Date.now(),
		};
		atomicWrite(path, reply);
		return reply;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		const current = readJson<unknown>(this.recordPath);
		if (
			validPeer(current) &&
			current.sessionId === this.record.sessionId &&
			current.pid === process.pid
		) {
			try {
				unlinkSync(this.recordPath);
			} catch {
				// best effort
			}
		}
	}
}
export interface PeerChannelPollerOptions {
	cwd: string;
	channelHome?: string;
	onPeers?: (peers: PeerChannelPeer[]) => void;
	onReply?: (reply: PeerOperatorReply) => void;
	intervalMs?: number;
	initialReplyReplayMs?: number;
}

export function createPeerChannelPoller(options: PeerChannelPollerOptions): {
	start: () => void;
	stop: () => void;
	pollNow: () => void;
} {
	const root = channelRoot(options.cwd, options.channelHome);
	const replies = replyDir(root);
	const seen = new Set<string>();
	const intervalMs = options.intervalMs ?? DEFAULT_POLL_MS;
	const initialReplyReplayMs =
		options.initialReplyReplayMs ?? INITIAL_REPLY_REPLAY_MS;
	let timer: ReturnType<typeof setInterval> | null = null;
	let initialized = false;
	let peerKey = "";

	const pollNow = (): void => {
		const peers = listPeerChannels(options.cwd, options.channelHome);
		const now = Date.now();
		const nextKey = peers
			.map(
				(peer) =>
					`${peer.peerId}:${peer.sessionId}:${peer.actor}:${peer.branch ?? ""}:${peer.clientSeenAt}:${peerClientAwake(peer, now) ? "recently-polled" : "queue-only"}`,
			)
			.join("|");
		if (nextKey !== peerKey) {
			peerKey = nextKey;
			options.onPeers?.(peers);
		}
		if (!existsSync(replies)) {
			initialized = true;
			return;
		}
		let files: string[] = [];
		try {
			assertSafePath(replies);
			files = readdirSync(replies)
				.filter((name) => name.endsWith(".json"))
				.sort();
		} catch {
			initialized = true;
			return;
		}
		for (const file of files.slice(-256)) {
			if (seen.has(file)) continue;
			const raw = readJson<unknown>(join(replies, file));
			if (!validReply(raw)) {
				seen.add(file);
				continue;
			}
			if (!initialized && now - raw.createdAt > initialReplyReplayMs) {
				seen.add(file);
				continue;
			}
			seen.add(file);
			options.onReply?.(raw);
		}
		initialized = true;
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
