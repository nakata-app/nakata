import {
	constants,
	closeSync,
	fchmodSync,
	fstatSync,
	ftruncateSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { redactSecrets } from "../agent/secret-guard.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import type { EpisodeOutcome } from "./types.ts";

const GENESIS = "0".repeat(64);
const LOCK_TIMEOUT_MS = 5_000;
const MAX_CHECKPOINT_BYTES = 16 * 1024;

interface EpisodeFrame {
	version: 1;
	sequence: number;
	previousHash: string;
	hash: string;
	episode: EpisodeOutcome;
}

interface EvolutionCheckpoint {
	version: 1;
	sequence: number;
	hash: string;
	offset: number;
}

interface FileFingerprint {
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

interface EvolutionTailCache {
	sequence: number;
	hash: string;
	offset: number;
	fingerprint: FileFingerprint;
	episodesById: Map<string, EpisodeOutcome>;
}

/**
 * Process-local cache of a tail that has already passed the full hash-chain
 * verifier. It is only a performance hint: every fast-path append still checks
 * the durable checkpoint and the event file's OS metadata. Any mismatch falls
 * back to parseFrames(), so cross-process writes or disk edits never inherit
 * trust from stale process memory.
 */
const verifiedTailCache = new Map<string, EvolutionTailCache>();

export function evolutionStorePaths(home: string = runtimeHome()): {
	dir: string;
	events: string;
	checkpoint: string;
	lock: string;
} {
	const dir = join(resolveNakataStateDir(home), "evolution");
	return {
		dir,
		events: join(dir, "episodes.jsonl"),
		checkpoint: join(dir, "checkpoint.json"),
		lock: join(dir, ".write.lock"),
	};
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function frameHash(
	sequence: number,
	previousHash: string,
	episode: EpisodeOutcome,
): string {
	return hash(`${sequence}\0${previousHash}\0${JSON.stringify(episode)}`);
}

function assertSafePath(home: string, target: string): void {
	const boundary = resolve(home);
	const absolute = resolve(target);
	const rel = relative(boundary, absolute);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error("evolution store path escapes runtime home");
	}
	const chain: string[] = [];
	let current = absolute;
	while (true) {
		chain.push(current);
		if (current === boundary) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	for (const entry of chain.reverse()) {
		if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error(`evolution store refuses symlink: ${entry}`);
		}
	}
}

function redactString(value: string): string {
	return redactSecrets(value).text
		.replace(
			/\b(?:sk-[A-Za-z0-9_-]{8,}|api[_-]?key\s*[:=]\s*\S+|token\s*[:=]\s*\S+|authorization\s*:\s*bearer\s+\S+)/gi,
			"[REDACTED]",
		)
		.replace(
			/\/(?:Users|home)\/[^/\s]+\/([^"\s]*)/g,
			(_match, tail: string) => `<workspace>/${tail}`,
		);
}

function redactValue(value: unknown): unknown {
	if (typeof value === "string") return redactString(value);
	if (Array.isArray(value)) return value.map(redactValue);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, redactValue(item)]),
		);
	}
	return value;
}

function sanitizeEpisode(episode: EpisodeOutcome): EpisodeOutcome {
	return redactValue(episode) as EpisodeOutcome;
}

function verifiedFrame(line: string, sequence: number, previousHash: string): EpisodeFrame {
	if (line.length === 0) throw new Error("evolution event frame is empty");
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new Error("evolution event frame is corrupt");
	}
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		!("episode" in parsed) ||
		!parsed.episode ||
		typeof parsed.episode !== "object" ||
		Array.isArray(parsed.episode) ||
		!("episodeId" in parsed.episode) ||
		typeof parsed.episode.episodeId !== "string" ||
		parsed.episode.episodeId.trim().length === 0
	) {
		throw new Error("evolution event frame is corrupt");
	}
	const frame = parsed as EpisodeFrame;
	const valid =
		frame.version === 1 &&
		frame.sequence === sequence &&
		frame.previousHash === previousHash &&
		frame.hash === frameHash(frame.sequence, frame.previousHash, frame.episode);
	if (!valid) throw new Error("evolution event hash chain is broken");
	return frame;
}

function existingRegularFile(path: string): boolean {
	const state = lstatSync(path, { throwIfNoEntry: false });
	if (!state) return false;
	if (state.isSymbolicLink()) throw new Error(`evolution store refuses symlink: ${path}`);
	if (!state.isFile()) throw new Error(`evolution store refuses non-file: ${path}`);
	return true;
}

function openRegularFile(path: string, flags: number, mode?: number): number {
	const fd = openSync(path, flags | constants.O_NOFOLLOW, mode);
	if (!fstatSync(fd).isFile()) {
		closeSync(fd);
		throw new Error(`evolution store refuses non-file: ${path}`);
	}
	return fd;
}

function parseFrames(path: string): {
	frames: EpisodeFrame[];
	validEnd: number;
	fileEnd: number;
	identity: { dev: number; ino: number } | null;
} {
	if (!existingRegularFile(path)) return { frames: [], validEnd: 0, fileEnd: 0, identity: null };
	const fd = openRegularFile(path, constants.O_RDONLY);
	try {
		const before = fstatSync(fd);
		const size = before.size;
		const buffer = Buffer.alloc(size);
		let read = 0;
		while (read < size) {
			const count = readSync(fd, buffer, read, size - read, read);
			if (count === 0) break;
			read += count;
		}
		const after = fstatSync(fd);
		if (
			read !== size ||
			after.size !== size ||
			after.mtimeMs !== before.mtimeMs ||
			after.ctimeMs !== before.ctimeMs
		) throw new Error("evolution event log changed during read");
		const raw = buffer.toString("utf8");
		const lastNewline = raw.lastIndexOf("\n");
		const complete = lastNewline < 0 ? "" : raw.slice(0, lastNewline + 1);
		const frames: EpisodeFrame[] = [];
		let previousHash = GENESIS;
		const lines = complete.split("\n");
		lines.pop();
		for (const [index, line] of lines.entries()) {
			const frame = verifiedFrame(line, index + 1, previousHash);
			frames.push(frame);
			previousHash = frame.hash;
		}
		return {
			frames,
			validEnd: Buffer.byteLength(complete),
			fileEnd: size,
			identity: { dev: before.dev, ino: before.ino },
		};
	} finally {
		closeSync(fd);
	}
}

function eventFingerprint(path: string): FileFingerprint | null {
	if (!existingRegularFile(path)) return null;
	const stat = lstatSync(path);
	return {
		dev: stat.dev,
		ino: stat.ino,
		size: stat.size,
		mtimeMs: stat.mtimeMs,
		ctimeMs: stat.ctimeMs,
	};
}

function sameFingerprint(left: FileFingerprint, right: FileFingerprint): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeMs === right.mtimeMs &&
		left.ctimeMs === right.ctimeMs
	);
}

function readCheckpoint(path: string): EvolutionCheckpoint | null {
	if (!existingRegularFile(path)) return null;
	const fd = openRegularFile(path, constants.O_RDONLY);
	let raw: string;
	try {
		const size = fstatSync(fd).size;
		if (size > MAX_CHECKPOINT_BYTES) {
			throw new Error("evolution checkpoint exceeds 16 KiB");
		}
		const buffer = Buffer.alloc(MAX_CHECKPOINT_BYTES + 1);
		let bytesRead = 0;
		while (bytesRead < buffer.length) {
			const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, bytesRead);
			if (count === 0) break;
			bytesRead += count;
		}
		if (bytesRead > MAX_CHECKPOINT_BYTES) {
			throw new Error("evolution checkpoint exceeds 16 KiB");
		}
		raw = buffer.toString("utf8", 0, bytesRead);
	} finally {
		closeSync(fd);
	}
	let value: Partial<EvolutionCheckpoint>;
	try {
		value = JSON.parse(raw) as Partial<EvolutionCheckpoint>;
	} catch {
		return null;
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.version !== 1 ||
		!Number.isInteger(value.sequence) ||
		(value.sequence ?? -1) < 0 ||
		typeof value.hash !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.hash) ||
		!Number.isInteger(value.offset) ||
		(value.offset ?? -1) < 0
	) {
		return null;
	}
	return value as EvolutionCheckpoint;
}

function cacheStillAuthoritative(
	home: string,
	paths: ReturnType<typeof evolutionStorePaths>,
	cache: EvolutionTailCache,
): boolean {
	assertSafePath(home, paths.events);
	assertSafePath(home, paths.checkpoint);
	const fingerprint = eventFingerprint(paths.events);
	if (!fingerprint || !sameFingerprint(fingerprint, cache.fingerprint)) return false;
	if (fingerprint.size !== cache.offset) return false;
	const checkpoint = readCheckpoint(paths.checkpoint);
	return (
		checkpoint?.sequence === cache.sequence &&
		checkpoint.hash === cache.hash &&
		checkpoint.offset === cache.offset
	);
}

function syncDirectory(path: string): void {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		if (!fstatSync(fd).isDirectory()) throw new Error(`evolution store refuses non-directory: ${path}`);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function atomicCheckpoint(path: string, content: string): void {
	const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd: number | undefined;
	try {
		fd = openRegularFile(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		fchmodSync(fd, 0o600);
		writeFileSync(fd, content);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temporary, path);
		syncDirectory(dirname(path));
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

function withLock<T>(
	home: string,
	callback: (paths: ReturnType<typeof evolutionStorePaths>) => T,
): T {
	const paths = evolutionStorePaths(home);
	assertSafePath(home, paths.dir);
	mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
	assertSafePath(home, paths.dir);
	const dirFd = openSync(paths.dir, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		if (!fstatSync(dirFd).isDirectory()) throw new Error("evolution store refuses non-directory");
		fchmodSync(dirFd, 0o700);
	} finally {
		closeSync(dirFd);
	}
	try {
		// Preserve withDirLock's own symlink error for paths.lock.
		return withDirLock(paths.lock, () => callback(paths), LOCK_TIMEOUT_MS);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("dir-lock timeout acquiring ")) {
			throw new Error("evolution store lock timeout");
		}
		throw error;
	}
}

export async function primeEpisodeStore(home: string = runtimeHome()): Promise<void> {
	const paths = evolutionStorePaths(home);
	const cacheKey = resolve(home);
	assertSafePath(home, paths.events);
	assertSafePath(home, paths.checkpoint);
	const cached = verifiedTailCache.get(cacheKey);
	if (cached && cacheStillAuthoritative(home, paths, cached)) return;
	const before = eventFingerprint(paths.events);
	if (!before) return;
	// readEpisodeOutcomes already verified this exact file in this process.
	const verified = outcomeCache.get(resolve(paths.events));
	if (verified && sameFingerprint(verified.fingerprint, before) && verified.validEnd === before.size) {
		const episodesById = new Map<string, EpisodeOutcome>();
		for (const item of verified.episodes) episodesById.set(item.episodeId, item);
		const current = verifiedTailCache.get(cacheKey);
		if (current && cacheStillAuthoritative(home, paths, current)) return;
		verifiedTailCache.set(cacheKey, { sequence: verified.sequence, hash: verified.lastHash, offset: before.size, fingerprint: before, episodesById });
		return;
	}
	const handle = await open(paths.events, constants.O_RDONLY | constants.O_NOFOLLOW);
	let buffer: Buffer;
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error(`evolution store refuses non-file: ${paths.events}`);
		if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) return;
		buffer = await handle.readFile();
		const afterRead = await handle.stat();
		if (afterRead.size !== stat.size || afterRead.mtimeMs !== stat.mtimeMs || afterRead.ctimeMs !== stat.ctimeMs) return;
	} finally {
		await handle.close();
	}
	if (buffer.length !== before.size || buffer[buffer.length - 1] !== 0x0a) return;
	const episodesById = new Map<string, EpisodeOutcome>();
	const ordered: EpisodeOutcome[] = [];
	let previousHash = GENESIS;
	let sequence = 0;
	for (let start = 0; start < buffer.length; ) {
		const end = buffer.indexOf(0x0a, start);
		const frame = verifiedFrame(buffer.toString("utf8", start, end), sequence + 1, previousHash);
		sequence = frame.sequence;
		previousHash = frame.hash;
		episodesById.set(frame.episode.episodeId, frame.episode);
		ordered.push(frame.episode);
		start = end + 1;
		if (sequence % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
	}
	const after = eventFingerprint(paths.events);
	if (!after || !sameFingerprint(before, after)) return;
	// The same verified pass seeds readEpisodeOutcomes, so the readers that
	// follow in this run do not parse and hash the whole log again.
	outcomeCache.set(resolve(paths.events), { fingerprint: after, episodes: ordered, validEnd: before.size, sequence, lastHash: previousHash });
	const current = verifiedTailCache.get(cacheKey);
	if (current && cacheStillAuthoritative(home, paths, current)) return;
	verifiedTailCache.set(cacheKey, { sequence, hash: previousHash, offset: before.size, fingerprint: after, episodesById });
}

export function appendEpisodeOutcome(options: {
	episode: EpisodeOutcome;
	home?: string;
}): EpisodeOutcome {
	if (typeof options.episode?.episodeId !== "string" || options.episode.episodeId.trim().length === 0) {
		throw new Error("evolution episodeId must be a non-empty string");
	}
	const episode = sanitizeEpisode(options.episode);
	const home = options.home ?? runtimeHome();
	const cacheKey = resolve(home);
	return withLock(home, (paths) => {
		assertSafePath(home, paths.events);
		assertSafePath(home, paths.checkpoint);
		// Reject oversized/malicious checkpoint even without a warm tail cache.
		readCheckpoint(paths.checkpoint);

		let sequence: number;
		let previousHash: string;
		let offset: number;
		let episodesById: Map<string, EpisodeOutcome>;
		let eventIdentity: { dev: number; ino: number } | null;
		const cached = verifiedTailCache.get(cacheKey);
		if (cached && cacheStillAuthoritative(home, paths, cached)) {
			sequence = cached.sequence;
			previousHash = cached.hash;
			offset = cached.offset;
			episodesById = cached.episodesById;
			eventIdentity = { dev: cached.fingerprint.dev, ino: cached.fingerprint.ino };
		} else {
			const parsed = parseFrames(paths.events);
			eventIdentity = parsed.identity;
			if (parsed.fileEnd > parsed.validEnd) {
				const repairFd = openRegularFile(paths.events, constants.O_RDWR);
				try {
					const state = fstatSync(repairFd);
					if (!parsed.identity || state.dev !== parsed.identity.dev || state.ino !== parsed.identity.ino || state.size !== parsed.fileEnd) {
						throw new Error("evolution event log changed during repair");
					}
					ftruncateSync(repairFd, parsed.validEnd);
					fsyncSync(repairFd);
				} finally {
					closeSync(repairFd);
				}
			}
			sequence = parsed.frames.length;
			previousHash = parsed.frames.at(-1)?.hash ?? GENESIS;
			offset = parsed.validEnd;
			episodesById = new Map(
				parsed.frames.map((frame) => [frame.episode.episodeId, frame.episode]),
			);
			const fingerprint = eventFingerprint(paths.events);
			if (fingerprint) {
				verifiedTailCache.set(cacheKey, {
					sequence,
					hash: previousHash,
					offset,
					fingerprint,
					episodesById,
				});
			} else {
				verifiedTailCache.delete(cacheKey);
			}
		}

		const duplicate = episodesById.get(options.episode.episodeId) ?? episodesById.get(episode.episodeId);
		if (duplicate) return duplicate;
		const nextSequence = sequence + 1;
		const frame: EpisodeFrame = {
			version: 1,
			sequence: nextSequence,
			previousHash,
			hash: frameHash(nextSequence, previousHash, episode),
			episode,
		};
		const line = `${JSON.stringify(frame)}\n`;
		const createsFile = !existingRegularFile(paths.events);
		const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
			(createsFile ? constants.O_EXCL : 0);
		const fd = openRegularFile(paths.events, flags, 0o600);
		try {
			const state = fstatSync(fd);
			if (
				state.size !== offset ||
				(!createsFile && (!eventIdentity || state.dev !== eventIdentity.dev || state.ino !== eventIdentity.ino))
			) {
				throw new Error("evolution event log changed before append");
			}
			fchmodSync(fd, 0o600);
			writeFileSync(fd, line);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (createsFile) syncDirectory(paths.dir);
		const nextOffset = offset + Buffer.byteLength(line);
		atomicCheckpoint(
			paths.checkpoint,
			`${JSON.stringify({ version: 1, sequence: nextSequence, hash: frame.hash, offset: nextOffset }, null, 2)}\n`,
		);

		const fingerprint = eventFingerprint(paths.events);
		if (fingerprint) {
			const nextEpisodesById = new Map(episodesById);
			nextEpisodesById.set(episode.episodeId, episode);
			verifiedTailCache.set(cacheKey, {
				sequence: nextSequence,
				hash: frame.hash,
				offset: nextOffset,
				fingerprint,
				episodesById: nextEpisodesById,
			});
		} else {
			verifiedTailCache.delete(cacheKey);
		}
		return episode;
	});
}

// Verified outcomes per event log, so a run does not re-read and re-hash the
// whole log for every reader. Three readers ran on every turn and the log is
// append-only and grows with each run (82 MB / 22k frames measured), which
// cost >1s of CPU before the first model request. An unchanged file is served
// from the cache; an appended one only verifies the new tail against the last
// verified hash; anything else (rewrite, truncation, other inode) re-reads.
interface OutcomeCache {
	fingerprint: FileFingerprint;
	episodes: EpisodeOutcome[];
	validEnd: number;
	sequence: number;
	lastHash: string;
}
const outcomeCache = new Map<string, OutcomeCache>();

function readTail(path: string, from: number, size: number, expected: FileFingerprint): string {
	const fd = openRegularFile(path, constants.O_RDONLY);
	try {
		const before = fstatSync(fd);
		if (!sameFingerprint(before, expected)) throw new Error("evolution event log changed during read");
		const buffer = Buffer.alloc(size - from);
		let read = 0;
		while (read < buffer.length) {
			const count = readSync(fd, buffer, read, buffer.length - read, from + read);
			if (count === 0) break;
			read += count;
		}
		if (read !== buffer.length || !sameFingerprint(fstatSync(fd), before)) {
			throw new Error("evolution event log changed during read");
		}
		return buffer.toString("utf8");
	} finally {
		closeSync(fd);
	}
}

export function readEpisodeOutcomes(
	options: { home?: string } = {},
): EpisodeOutcome[] {
	const home = options.home ?? runtimeHome();
	const paths = evolutionStorePaths(home);
	assertSafePath(home, paths.events);
	assertSafePath(home, paths.checkpoint);
	readCheckpoint(paths.checkpoint);
	const key = resolve(paths.events);
	const fingerprint = eventFingerprint(paths.events);
	if (!fingerprint) {
		outcomeCache.delete(key);
		return [];
	}
	const hit = outcomeCache.get(key);
	if (hit && sameFingerprint(hit.fingerprint, fingerprint)) return hit.episodes.slice();
	if (hit && hit.fingerprint.dev === fingerprint.dev && hit.fingerprint.ino === fingerprint.ino && fingerprint.size > hit.validEnd) {
		try {
			const raw = readTail(paths.events, hit.validEnd, fingerprint.size, fingerprint);
			const lastNewline = raw.lastIndexOf("\n");
			const complete = lastNewline < 0 ? "" : raw.slice(0, lastNewline + 1);
			const lines = complete.split("\n");
			lines.pop();
			const episodes = hit.episodes.slice();
			let sequence = hit.sequence;
			let lastHash = hit.lastHash;
			for (const line of lines) {
				const frame = verifiedFrame(line, sequence + 1, lastHash);
				episodes.push(frame.episode);
				sequence = frame.sequence;
				lastHash = frame.hash;
			}
			const validEnd = hit.validEnd + Buffer.byteLength(complete);
			// Same trust anchor as the tail cache above: the writer's checkpoint
			// must agree with where the verified chain now ends. A log rewritten
			// in place before the cached offset cannot match it.
			const checkpoint = readCheckpoint(paths.checkpoint);
			const anchored = checkpoint?.sequence === sequence && checkpoint.hash === lastHash && checkpoint.offset === validEnd;
			const after = eventFingerprint(paths.events);
			if (anchored && after && sameFingerprint(after, fingerprint)) {
				outcomeCache.set(key, { fingerprint, episodes, validEnd, sequence, lastHash });
				return episodes.slice();
			}
		} catch {
			// The tail does not continue the verified chain: fall through and
			// verify the whole log, which reports the real error if there is one.
		}
	}
	const parsed = parseFrames(paths.events);
	const episodes = parsed.frames.map((frame) => frame.episode);
	const last = parsed.frames.at(-1);
	const after = eventFingerprint(paths.events);
	if (after && sameFingerprint(after, fingerprint)) {
		outcomeCache.set(key, {
			fingerprint,
			episodes,
			validEnd: parsed.validEnd,
			sequence: last?.sequence ?? 0,
			lastHash: last?.hash ?? GENESIS,
		});
	}
	return episodes.slice();
}
