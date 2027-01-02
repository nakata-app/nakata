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
	readFileSync,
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
const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;
// Rewrite the cross-process snapshot once this many frames appended after its
// verified end have been re-verified from the log (keeps the next process's
// read O(appended) instead of O(whole log) without paying a write per append).
const SNAPSHOT_REFRESH_FRAMES = 256;
const STREAM_CHUNK_BYTES = 256 * 1024;
const TAIL_SCAN_CHUNK_BYTES = 64 * 1024;
const MAX_DIRECT_TAIL_BYTES = 4 * 1024 * 1024;
const DEFAULT_RECENT_LIMIT = 50;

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

interface EpisodeLocation {
	offset: number;
	length: number;
}

interface EvolutionTailCache {
	sequence: number;
	hash: string;
	offset: number;
	fingerprint: FileFingerprint;
	episodeLocations: Map<string, EpisodeLocation>;
}

/**
 * Process-local cache of a tail that has already passed the full hash-chain
 * verifier. It is only a performance hint: every fast-path append still checks
 * the durable checkpoint and the event file's OS metadata. Any mismatch falls
 * back to streamFrames(), so cross-process writes or disk edits never inherit
 * trust from stale process memory.
 */
const verifiedTailCache = new Map<string, EvolutionTailCache>();

/**
 * The raw JSON value of the top-level "episode" field of a canonical frame
 * line, or null when the line is not in the writer's canonical order. Fast
 * paths only: every caller falls back to JSON.stringify(frame.episode) when
 * this slice does not reproduce the stored frame hash.
 */
function rawEpisodeJson(line: string): string | null {
	if (!line.endsWith("}")) return null;
	const marker = '"episode":';
	const index = line.indexOf(marker);
	if (index < 0) return null;
	return line.slice(index + marker.length, -1);
}

export function evolutionStorePaths(home: string = runtimeHome()): {
	dir: string;
	events: string;
	checkpoint: string;
	snapshot: string;
	lock: string;
} {
	const dir = join(resolveNakataStateDir(home), "evolution");
	return {
		dir,
		events: join(dir, "episodes.jsonl"),
		checkpoint: join(dir, "checkpoint.json"),
		snapshot: join(dir, "episodes.snapshot.json"),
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

function parseVerifiedFrameStructure(line: string): EpisodeFrame {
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
	return parsed as EpisodeFrame;
}

function verifiedFrame(line: string, sequence: number, previousHash: string): EpisodeFrame {
	const frame = parseVerifiedFrameStructure(line);
	let valid =
		frame.version === 1 &&
		frame.sequence === sequence &&
		frame.previousHash === previousHash;
	if (valid) {
		// Hashing the raw episode slice avoids re-serializing every episode
		// (~65ms over 8k frames). A non-canonical slice still verifies through
		// the canonical stringify path below.
		const raw = rawEpisodeJson(line);
		const matched =
			raw !== null &&
			frame.hash === hash(`${frame.sequence}\0${frame.previousHash}\0${raw}`);
		valid = matched || frame.hash === frameHash(frame.sequence, frame.previousHash, frame.episode);
	}
	if (!valid) throw new Error("evolution event hash chain is broken");
	return frame;
}

function verifiedTailStartFrame(line: string): EpisodeFrame {
	const frame = parseVerifiedFrameStructure(line);
	let valid =
		frame.version === 1 &&
		Number.isInteger(frame.sequence) &&
		frame.sequence > 1 &&
		typeof frame.previousHash === "string" &&
		/^[a-f0-9]{64}$/.test(frame.previousHash);
	if (valid) {
		const raw = rawEpisodeJson(line);
		const matched =
			raw !== null &&
			frame.hash === hash(`${frame.sequence}\0${frame.previousHash}\0${raw}`);
		valid = matched || frame.hash === frameHash(frame.sequence, frame.previousHash, frame.episode);
	}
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

function readExactSync(fd: number, target: Buffer, length: number, position: number): void {
	let read = 0;
	while (read < length) {
		const count = readSync(fd, target, read, length - read, position + read);
		if (count === 0) break;
		read += count;
	}
	if (read !== length) throw new Error("evolution event log changed during read");
}

function readEpisodeAtLocation(
	path: string,
	location: EpisodeLocation,
	expected: FileFingerprint,
): EpisodeOutcome {
	const fd = openRegularFile(path, constants.O_RDONLY);
	try {
		const before = fstatSync(fd);
		if (!sameFingerprint(before, expected)) {
			throw new Error("evolution event log changed before append");
		}
		const buffer = Buffer.allocUnsafe(location.length);
		readExactSync(fd, buffer, location.length, location.offset);
		if (!sameFingerprint(fstatSync(fd), before)) {
			throw new Error("evolution event log changed during read");
		}
		const frame = parseVerifiedFrameStructure(buffer.toString("utf8"));
		return frame.episode;
	} finally {
		closeSync(fd);
	}
}

interface StreamedFramesResult {
	episodes: EpisodeOutcome[];
	episodeLocations: Map<string, EpisodeLocation>;
	sequence: number;
	lastHash: string;
	validEnd: number;
	fileEnd: number;
	identity: { dev: number; ino: number } | null;
}

function streamFrames(path: string, collectEpisodes: boolean): StreamedFramesResult {
	if (!existingRegularFile(path)) {
		return {
			episodes: [],
			episodeLocations: new Map(),
			sequence: 0,
			lastHash: GENESIS,
			validEnd: 0,
			fileEnd: 0,
			identity: null,
		};
	}
	const fd = openRegularFile(path, constants.O_RDONLY);
	try {
		const before = fstatSync(fd);
		const size = before.size;
		const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, size)));
		const episodes: EpisodeOutcome[] = [];
		const episodeLocations = new Map<string, EpisodeLocation>();
		let carry = Buffer.alloc(0);
		let carryOffset = 0;
		let pos = 0;
		let sequence = 0;
		let previousHash = GENESIS;
		let validEnd = 0;

		while (pos < size) {
			const toRead = Math.min(chunk.length, size - pos);
			let readInChunk = 0;
			while (readInChunk < toRead) {
				const count = readSync(fd, chunk, readInChunk, toRead - readInChunk, pos + readInChunk);
				if (count === 0) break;
				readInChunk += count;
			}
			if (readInChunk === 0) break;
			const chunkSlice = chunk.subarray(0, readInChunk);
			const view = carry.length > 0 ? Buffer.concat([carry, chunkSlice]) : chunkSlice;
			const viewBaseOffset = carry.length > 0 ? carryOffset : pos;
			pos += readInChunk;

			let start = 0;
			while (true) {
				const nl = view.indexOf(0x0a, start);
				if (nl < 0) break;
				const line = view.toString("utf8", start, nl);
				const frame = verifiedFrame(line, sequence + 1, previousHash);
				sequence = frame.sequence;
				previousHash = frame.hash;
				const lineStartOffset = viewBaseOffset + start;
				const lineLength = nl - start;
				episodeLocations.set(frame.episode.episodeId, {
					offset: lineStartOffset,
					length: lineLength,
				});
				if (collectEpisodes) episodes.push(frame.episode);
				validEnd = lineStartOffset + lineLength + 1;
				start = nl + 1;
			}
			if (start < view.length) {
				carry = Buffer.from(view.subarray(start));
				carryOffset = viewBaseOffset + start;
			} else {
				carry = Buffer.alloc(0);
				carryOffset = pos;
			}
		}

		const after = fstatSync(fd);
		if (
			pos !== size ||
			after.size !== size ||
			after.mtimeMs !== before.mtimeMs ||
			after.ctimeMs !== before.ctimeMs
		) {
			throw new Error("evolution event log changed during read");
		}
		return {
			episodes,
			episodeLocations,
			sequence,
			lastHash: previousHash,
			validEnd,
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
		const current = verifiedTailCache.get(cacheKey);
		if (current && cacheStillAuthoritative(home, paths, current)) return;
		if (verified.episodeLocations) {
			verifiedTailCache.set(cacheKey, {
				sequence: verified.sequence,
				hash: verified.lastHash,
				offset: before.size,
				fingerprint: before,
				episodeLocations: verified.episodeLocations,
			});
			return;
		}
	}
	// A cross-process snapshot that the checkpoint anchors at the file's
	// current end is the same verified tail as a full in-process pass.
	const loaded = loadSnapshotOutcomes(paths, before);
	if (loaded && loaded.validEnd === before.size) {
		const afterLoad = eventFingerprint(paths.events);
		const anchored =
			loaded.sequence === loaded.snapshotSequence ||
			(() => {
				const checkpoint = readCheckpoint(paths.checkpoint);
				return (
					checkpoint?.sequence === loaded.sequence &&
					checkpoint.hash === loaded.lastHash &&
					checkpoint.offset === loaded.validEnd
				);
			})();
		if (anchored && afterLoad && sameFingerprint(afterLoad, before)) {
			outcomeCache.set(resolve(paths.events), {
				fingerprint: afterLoad,
				episodes: loaded.episodes,
				validEnd: loaded.validEnd,
				sequence: loaded.sequence,
				lastHash: loaded.lastHash,
				episodeLocations: loaded.episodeLocations,
			});
			verifiedTailCache.set(cacheKey, {
				sequence: loaded.sequence,
				hash: loaded.lastHash,
				offset: loaded.validEnd,
				fingerprint: afterLoad,
				episodeLocations: loaded.episodeLocations,
			});
			return;
		}
	}
	const handle = await open(paths.events, constants.O_RDONLY | constants.O_NOFOLLOW);
	const episodeLocations = new Map<string, EpisodeLocation>();
	const ordered: EpisodeOutcome[] = [];
	let previousHash = GENESIS;
	let sequence = 0;
	let validEnd = 0;
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error(`evolution store refuses non-file: ${paths.events}`);
		if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) return;
		if (before.size === 0) return;

		const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, before.size));
		let carry = Buffer.alloc(0);
		let carryOffset = 0;
		let pos = 0;
		while (pos < before.size) {
			const toRead = Math.min(chunk.length, before.size - pos);
			let readInChunk = 0;
			while (readInChunk < toRead) {
				const res = await handle.read(chunk, readInChunk, toRead - readInChunk, pos + readInChunk);
				if (res.bytesRead === 0) break;
				readInChunk += res.bytesRead;
			}
			if (readInChunk === 0) break;
			const chunkSlice = chunk.subarray(0, readInChunk);
			const view = carry.length > 0 ? Buffer.concat([carry, chunkSlice]) : chunkSlice;
			const viewBaseOffset = carry.length > 0 ? carryOffset : pos;
			pos += readInChunk;

			let start = 0;
			while (true) {
				const nl = view.indexOf(0x0a, start);
				if (nl < 0) break;
				const frame = verifiedFrame(view.toString("utf8", start, nl), sequence + 1, previousHash);
				sequence = frame.sequence;
				previousHash = frame.hash;
				const lineStartOffset = viewBaseOffset + start;
				const lineLength = nl - start;
				episodeLocations.set(frame.episode.episodeId, {
					offset: lineStartOffset,
					length: lineLength,
				});
				ordered.push(frame.episode);
				validEnd = lineStartOffset + lineLength + 1;
				start = nl + 1;
				if (sequence % 50 === 0) await new Promise((r) => setImmediate(r));
			}
			if (start < view.length) {
				carry = Buffer.from(view.subarray(start));
				carryOffset = viewBaseOffset + start;
			} else {
				carry = Buffer.alloc(0);
				carryOffset = pos;
			}
		}
		const afterRead = await handle.stat();
		if (
			pos !== before.size ||
			validEnd !== before.size ||
			afterRead.size !== stat.size ||
			afterRead.mtimeMs !== stat.mtimeMs ||
			afterRead.ctimeMs !== stat.ctimeMs
		) {
			return;
		}
	} finally {
		await handle.close();
	}
	const after = eventFingerprint(paths.events);
	if (!after || !sameFingerprint(before, after)) return;
	// The same verified pass seeds readEpisodeOutcomes, so the readers that
	// follow in this run do not parse and hash the whole log again.
	outcomeCache.set(resolve(paths.events), {
		fingerprint: after,
		episodes: ordered,
		validEnd: before.size,
		sequence,
		lastHash: previousHash,
		episodeLocations,
	});
	const current = verifiedTailCache.get(cacheKey);
	if (current && cacheStillAuthoritative(home, paths, current)) return;
	verifiedTailCache.set(cacheKey, {
		sequence,
		hash: previousHash,
		offset: before.size,
		fingerprint: after,
		episodeLocations,
	});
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
		const eventsKey = resolve(paths.events);
		assertSafePath(home, paths.events);
		assertSafePath(home, paths.checkpoint);
		// Reject oversized/malicious checkpoint even without a warm tail cache.
		readCheckpoint(paths.checkpoint);

		let sequence: number;
		let previousHash: string;
		let offset: number;
		let episodeLocations: Map<string, EpisodeLocation>;
		let eventIdentity: { dev: number; ino: number } | null;
		let activeFingerprint: FileFingerprint | null = null;
		const cached = verifiedTailCache.get(cacheKey);
		if (cached && cacheStillAuthoritative(home, paths, cached)) {
			sequence = cached.sequence;
			previousHash = cached.hash;
			offset = cached.offset;
			episodeLocations = cached.episodeLocations;
			eventIdentity = { dev: cached.fingerprint.dev, ino: cached.fingerprint.ino };
			activeFingerprint = cached.fingerprint;
		} else {
			const parsed = streamFrames(paths.events, false);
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
			sequence = parsed.sequence;
			previousHash = parsed.lastHash;
			offset = parsed.validEnd;
			episodeLocations = parsed.episodeLocations;
			const fingerprint = eventFingerprint(paths.events);
			if (fingerprint) {
				activeFingerprint = fingerprint;
				verifiedTailCache.set(cacheKey, {
					sequence,
					hash: previousHash,
					offset,
					fingerprint,
					episodeLocations,
				});
			} else {
				verifiedTailCache.delete(cacheKey);
			}
		}

		const duplicateLoc =
			episodeLocations.get(options.episode.episodeId) ?? episodeLocations.get(episode.episodeId);
		if (duplicateLoc && activeFingerprint) {
			return readEpisodeAtLocation(paths.events, duplicateLoc, activeFingerprint);
		}
		const nextSequence = sequence + 1;
		const frame: EpisodeFrame = {
			version: 1,
			sequence: nextSequence,
			previousHash,
			hash: frameHash(nextSequence, previousHash, episode),
			episode,
		};
		const line = `${JSON.stringify(frame)}\n`;
		const lineByteLength = Buffer.byteLength(line);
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
		const nextOffset = offset + lineByteLength;
		atomicCheckpoint(
			paths.checkpoint,
			`${JSON.stringify({ version: 1, sequence: nextSequence, hash: frame.hash, offset: nextOffset }, null, 2)}\n`,
		);

		const fingerprint = eventFingerprint(paths.events);
		if (fingerprint) {
			// Update the verified index in-place after disk commit + checkpoint instead of
			// cloning O(N) entries on every warm append.
			episodeLocations.set(episode.episodeId, {
				offset,
				length: lineByteLength - 1,
			});
			verifiedTailCache.set(cacheKey, {
				sequence: nextSequence,
				hash: frame.hash,
				offset: nextOffset,
				fingerprint,
				episodeLocations,
			});
			const outcomeHit = outcomeCache.get(eventsKey);
			if (outcomeHit && outcomeHit.validEnd === offset && outcomeHit.lastHash === previousHash) {
				outcomeHit.episodes.push(episode);
				outcomeCache.set(eventsKey, {
					fingerprint,
					episodes: outcomeHit.episodes,
					validEnd: nextOffset,
					sequence: nextSequence,
					lastHash: frame.hash,
					episodeLocations,
				});
			} else {
				outcomeCache.delete(eventsKey);
			}
			const recentHit = recentOutcomeCache.get(eventsKey);
			if (recentHit && recentHit.validEnd === offset && recentHit.lastHash === previousHash) {
				recentHit.episodes.push(episode);
				recentOutcomeCache.set(eventsKey, {
					fingerprint,
					episodes: recentHit.episodes,
					validEnd: nextOffset,
					sequence: nextSequence,
					lastHash: frame.hash,
					reachedGenesis: recentHit.reachedGenesis,
				});
			} else {
				recentOutcomeCache.delete(eventsKey);
			}
		} else {
			verifiedTailCache.delete(cacheKey);
			outcomeCache.delete(eventsKey);
			recentOutcomeCache.delete(eventsKey);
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
	episodeLocations?: Map<string, EpisodeLocation>;
}
const outcomeCache = new Map<string, OutcomeCache>();

// Cross-process snapshot of a fully verified outcome log. A new process would
// otherwise re-read, re-parse and re-hash every frame of the append-only log
// before its first model request (measured 468-775ms at 104MB/30k frames). The
// snapshot is only trusted when the event file's OS fingerprint still matches
// the bytes it was written for, the writer's durable checkpoint agrees with
// its chain tip, and any frames appended after its offset verify against that
// tip. Anything else falls back to streamFrames(), which owns error reporting.
interface EvolutionSnapshot {
	version: 1;
	fingerprint: FileFingerprint;
	sequence: number;
	hash: string;
	offset: number;
	episodes: EpisodeOutcome[];
	// [episodeId, lineStartOffset, lineLength] for every unique episode, so a
	// fresh process can serve dedup/appends at O(1) without re-reading the log.
	episodeLocations: Array<[string, number, number]>;
}

function validSnapshotFingerprint(value: unknown): value is FileFingerprint {
	if (!value || typeof value !== "object") return false;
	const f = value as Record<string, unknown>;
	return (
		typeof f.dev === "number" &&
		typeof f.ino === "number" &&
		typeof f.size === "number" &&
		typeof f.mtimeMs === "number" &&
		typeof f.ctimeMs === "number"
	);
}

function readSnapshot(paths: ReturnType<typeof evolutionStorePaths>): EvolutionSnapshot | null {
	if (!existingRegularFile(paths.snapshot)) return null;
	const fd = openRegularFile(paths.snapshot, constants.O_RDONLY);
	let raw: Buffer;
	try {
		const size = fstatSync(fd).size;
		if (size > MAX_SNAPSHOT_BYTES) return null;
		raw = readFileSync(fd);
		if (raw.length !== size) return null;
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
	let value: unknown;
	try {
		value = JSON.parse(raw.toString("utf8"));
	} catch {
		return null;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const snap = value as Record<string, unknown>;
	if (
		snap.version !== 1 ||
		!validSnapshotFingerprint(snap.fingerprint) ||
		!Number.isInteger(snap.sequence) ||
		(snap.sequence as number) < 0 ||
		typeof snap.hash !== "string" ||
		!/^[a-f0-9]{64}$/.test(snap.hash) ||
		!Number.isInteger(snap.offset) ||
		(snap.offset as number) < 0 ||
		!Array.isArray(snap.episodes) ||
		snap.episodes.length !== snap.sequence ||
		!Array.isArray(snap.episodeLocations) ||
		snap.episodeLocations.length > snap.episodes.length
	) {
		return null;
	}
	const episodeIds = new Set<string>();
	for (const episode of snap.episodes as EpisodeOutcome[]) {
		if (
			!episode ||
			typeof episode !== "object" ||
			typeof episode.episodeId !== "string" ||
			episode.episodeId.trim().length === 0
		) {
			return null;
		}
		episodeIds.add(episode.episodeId);
	}
	const locationIds = new Set<string>();
	for (const entry of snap.episodeLocations as unknown[]) {
		if (!Array.isArray(entry) || entry.length !== 3) return null;
		const [id, offset, length] = entry;
		if (
			typeof id !== "string" ||
			!episodeIds.has(id) ||
			locationIds.has(id) ||
			!Number.isInteger(offset) ||
			(offset as number) < 0 ||
			!Number.isInteger(length) ||
			(length as number) < 0
		) {
			return null;
		}
		locationIds.add(id);
	}
	return snap as unknown as EvolutionSnapshot;
}

function writeSnapshot(
	home: string,
	paths: ReturnType<typeof evolutionStorePaths>,
	fingerprint: FileFingerprint,
	sequence: number,
	hash: string,
	offset: number,
	episodes: EpisodeOutcome[],
	episodeLocations: Map<string, EpisodeLocation> | null | undefined,
): void {
	try {
		assertSafePath(home, paths.snapshot);
		const snapshot: EvolutionSnapshot = {
			version: 1,
			fingerprint,
			sequence,
			hash,
			offset,
			episodes,
			episodeLocations: episodeLocations
				? Array.from(episodeLocations, ([id, location]) => [
						id,
						location.offset,
						location.length,
					])
				: [],
		};
		atomicCheckpoint(paths.snapshot, JSON.stringify(snapshot));
	} catch {
		// A snapshot is an optimization; a failed write must never break readers
		// and a symlink at the snapshot path is simply not written through.
	}
}

/**
 * Serve a verified snapshot when the event log still matches the bytes it was
 * written for (same file identity and size) and the durable checkpoint anchors
 * its chain tip. A log that grew since is accepted only when the appended tail
 * verifies from the snapshot's tip to the checkpoint's tip.
 */
function loadSnapshotOutcomes(
	paths: ReturnType<typeof evolutionStorePaths>,
	fingerprint: FileFingerprint,
): {
	episodes: EpisodeOutcome[];
	sequence: number;
	lastHash: string;
	validEnd: number;
	snapshotSequence: number;
	episodeLocations: Map<string, EpisodeLocation>;
} | null {
	try {
		return loadSnapshotOutcomesUnsafe(paths, fingerprint);
	} catch {
		// The snapshot is a cache: an unreadable, symlinked or malformed one
		// must fall back to full verification, never fail the reader.
		return null;
	}
}

function loadSnapshotOutcomesUnsafe(
	paths: ReturnType<typeof evolutionStorePaths>,
	fingerprint: FileFingerprint,
): {
	episodes: EpisodeOutcome[];
	sequence: number;
	lastHash: string;
	validEnd: number;
	snapshotSequence: number;
	episodeLocations: Map<string, EpisodeLocation>;
} | null {
	const snap = readSnapshot(paths);
	if (!snap) return null;
	const episodeLocations = new Map<string, EpisodeLocation>();
	for (const [id, offset, length] of snap.episodeLocations) {
		episodeLocations.set(id, { offset, length });
	}
	const fp = snap.fingerprint;
	if (fp.dev !== fingerprint.dev || fp.ino !== fingerprint.ino) return null;
	// A snapshot always describes a log that ended on a frame boundary.
	if (snap.offset !== fp.size || snap.offset > fingerprint.size) return null;
	// Unchanged file: the snapshot's own fingerprint must be the file's.
	if (fp.size === fingerprint.size && !sameFingerprint(fp, fingerprint)) return null;
	const checkpoint = readCheckpoint(paths.checkpoint);
	// Only trust the snapshot when the writer's durable checkpoint anchors the
	// current end of the log: it must cover the snapshot's chain tip and the
	// whole file, so no complete or torn frame is silently left unread.
	if (
		!checkpoint ||
		checkpoint.offset !== fingerprint.size ||
		checkpoint.offset < snap.offset ||
		checkpoint.sequence < snap.sequence
	) {
		return null;
	}
	if (checkpoint.offset === snap.offset) {
		if (checkpoint.sequence !== snap.sequence || checkpoint.hash !== snap.hash) return null;
		return {
			episodes: snap.episodes,
			sequence: snap.sequence,
			lastHash: snap.hash,
			validEnd: snap.offset,
			snapshotSequence: snap.sequence,
			episodeLocations,
		};
	}
	try {
		const tail = readTail(paths.events, snap.offset, checkpoint.offset, fingerprint);
		if (!tail.endsWith("\n")) return null;
		const lines = tail.slice(0, -1).split("\n");
		const episodes = snap.episodes.slice();
		let sequence = snap.sequence;
		let lastHash = snap.hash;
		let lineOffset = snap.offset;
		for (const line of lines) {
			const frame = verifiedFrame(line, sequence + 1, lastHash);
			episodes.push(frame.episode);
			const lineBytes = Buffer.byteLength(line);
			episodeLocations.set(frame.episode.episodeId, {
				offset: lineOffset,
				length: lineBytes,
			});
			lineOffset += lineBytes + 1;
			sequence = frame.sequence;
			lastHash = frame.hash;
		}
		if (sequence !== checkpoint.sequence || lastHash !== checkpoint.hash) return null;
		return {
			episodes,
			sequence,
			lastHash,
			validEnd: checkpoint.offset,
			snapshotSequence: snap.sequence,
			episodeLocations,
		};
	} catch {
		return null;
	}
}

interface RecentOutcomeCache {
	fingerprint: FileFingerprint;
	episodes: EpisodeOutcome[];
	validEnd: number;
	sequence: number;
	lastHash: string;
	reachedGenesis: boolean;
}
const recentOutcomeCache = new Map<string, RecentOutcomeCache>();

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

function findTailWindow(
	fd: number,
	size: number,
	limit: number,
): { windowStart: number; validEnd: number } {
	if (size === 0) return { windowStart: 0, validEnd: 0 };
	const chunk = Buffer.allocUnsafe(Math.min(TAIL_SCAN_CHUNK_BYTES, size));
	let validEnd = 0;
	let pos = size;
	while (pos > 0) {
		const readStart = Math.max(0, pos - chunk.length);
		const len = pos - readStart;
		readExactSync(fd, chunk, len, readStart);
		const nl = chunk.subarray(0, len).lastIndexOf(0x0a);
		if (nl >= 0) {
			validEnd = readStart + nl + 1;
			break;
		}
		pos = readStart;
	}
	if (validEnd === 0) return { windowStart: 0, validEnd: 0 };
	if (validEnd === 1) return { windowStart: 0, validEnd: 1 };

	let scanPos = validEnd - 1;
	let newlinesSeen = 0;
	let windowStart = 0;
	while (scanPos > 0) {
		const readStart = Math.max(0, scanPos - chunk.length);
		const len = scanPos - readStart;
		readExactSync(fd, chunk, len, readStart);
		for (let i = len - 1; i >= 0; i--) {
			if (chunk[i] === 0x0a) {
				newlinesSeen++;
				if (newlinesSeen === limit) {
					windowStart = readStart + i + 1;
					scanPos = 0;
					break;
				}
			}
		}
		if (newlinesSeen < limit) scanPos = readStart;
	}
	return { windowStart, validEnd };
}

export function readRecentEpisodeOutcomes(
	options: { home?: string; limit?: number } = {},
): EpisodeOutcome[] {
	const home = options.home ?? runtimeHome();
	const paths = evolutionStorePaths(home);
	assertSafePath(home, paths.events);
	assertSafePath(home, paths.checkpoint);
	const checkpoint = readCheckpoint(paths.checkpoint);
	const key = resolve(paths.events);
	const fingerprint = eventFingerprint(paths.events);
	if (!fingerprint) {
		outcomeCache.delete(key);
		recentOutcomeCache.delete(key);
		return [];
	}
	const limit = options.limit ?? DEFAULT_RECENT_LIMIT;
	if (!Number.isFinite(limit) || limit <= 0) return [];
	const maxCount = Math.floor(limit);

	const fullHit = outcomeCache.get(key);
	if (fullHit && sameFingerprint(fullHit.fingerprint, fingerprint)) {
		return fullHit.episodes.slice(-maxCount);
	}

	const recentHit = recentOutcomeCache.get(key);
	if (
		recentHit &&
		sameFingerprint(recentHit.fingerprint, fingerprint) &&
		(recentHit.reachedGenesis || recentHit.episodes.length >= maxCount)
	) {
		return recentHit.episodes.slice(-maxCount);
	}
	if (
		recentHit &&
		recentHit.fingerprint.dev === fingerprint.dev &&
		recentHit.fingerprint.ino === fingerprint.ino &&
		fingerprint.size > recentHit.validEnd &&
		(recentHit.reachedGenesis || recentHit.episodes.length >= maxCount)
	) {
		try {
			const raw = readTail(paths.events, recentHit.validEnd, fingerprint.size, fingerprint);
			const lastNewline = raw.lastIndexOf("\n");
			const complete = lastNewline < 0 ? "" : raw.slice(0, lastNewline + 1);
			const lines = complete.split("\n");
			lines.pop();
			const appended: EpisodeOutcome[] = [];
			let sequence = recentHit.sequence;
			let lastHash = recentHit.lastHash;
			for (const line of lines) {
				const frame = verifiedFrame(line, sequence + 1, lastHash);
				appended.push(frame.episode);
				sequence = frame.sequence;
				lastHash = frame.hash;
			}
			const validEnd = recentHit.validEnd + Buffer.byteLength(complete);
			const anchored =
				checkpoint?.sequence === sequence &&
				checkpoint.hash === lastHash &&
				checkpoint.offset === validEnd;
			const after = eventFingerprint(paths.events);
			if (anchored && after && sameFingerprint(after, fingerprint)) {
				let combined = recentHit.episodes.concat(appended);
				let reachedGenesis = recentHit.reachedGenesis;
				const cap = Math.max(maxCount * 4, 1000);
				if (combined.length > cap) {
					combined = combined.slice(-maxCount);
					reachedGenesis = false;
				}
				recentOutcomeCache.set(key, {
					fingerprint,
					episodes: combined,
					validEnd,
					sequence,
					lastHash,
					reachedGenesis,
				});
				return combined.slice(-maxCount);
			}
		} catch {
			// Fall through to tail scan / full verification below.
		}
	}

	let windowStart = 0;
	let validEnd = 0;
	let tailBuffer: Buffer | null = null;
	const fd = openRegularFile(paths.events, constants.O_RDONLY);
	try {
		const before = fstatSync(fd);
		if (!sameFingerprint(before, fingerprint)) {
			throw new Error("evolution event log changed during read");
		}
		if (before.size === 0) return [];
		const span = findTailWindow(fd, before.size, maxCount);
		windowStart = span.windowStart;
		validEnd = span.validEnd;
		if (validEnd === 0) {
			if (!sameFingerprint(fstatSync(fd), before)) {
				throw new Error("evolution event log changed during read");
			}
			return [];
		}
		if (validEnd - windowStart <= MAX_DIRECT_TAIL_BYTES) {
			tailBuffer = Buffer.allocUnsafe(validEnd - windowStart);
			readExactSync(fd, tailBuffer, tailBuffer.length, windowStart);
			if (!sameFingerprint(fstatSync(fd), before)) {
				throw new Error("evolution event log changed during read");
			}
		}
	} finally {
		closeSync(fd);
	}

	if (!tailBuffer) {
		return readEpisodeOutcomes({ home }).slice(-maxCount);
	}

	const episodes: EpisodeOutcome[] = [];
	let sequence = 0;
	let lastHash = GENESIS;
	let cursor = 0;
	while (cursor < tailBuffer.length) {
		const nl = tailBuffer.indexOf(0x0a, cursor);
		if (nl < 0) break;
		const line = tailBuffer.toString("utf8", cursor, nl);
		const frame =
			cursor === 0 && windowStart > 0
				? verifiedTailStartFrame(line)
				: verifiedFrame(
						line,
						cursor === 0 ? 1 : sequence + 1,
						cursor === 0 ? GENESIS : lastHash,
					);
		episodes.push(frame.episode);
		sequence = frame.sequence;
		lastHash = frame.hash;
		cursor = nl + 1;
	}

	const anchored =
		windowStart === 0 ||
		(checkpoint !== null &&
			checkpoint.sequence === sequence &&
			checkpoint.hash === lastHash &&
			checkpoint.offset === validEnd);
	if (!anchored) {
		return readEpisodeOutcomes({ home }).slice(-maxCount);
	}

	const after = eventFingerprint(paths.events);
	if (after && sameFingerprint(after, fingerprint)) {
		recentOutcomeCache.set(key, {
			fingerprint,
			episodes,
			validEnd,
			sequence,
			lastHash,
			reachedGenesis: windowStart === 0,
		});
	}
	return episodes.slice(-maxCount);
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
	const cacheKey = resolve(home);
	const fingerprint = eventFingerprint(paths.events);
	if (!fingerprint) {
		outcomeCache.delete(key);
		recentOutcomeCache.delete(key);
		return [];
	}
	const hit = outcomeCache.get(key);
	if (hit && sameFingerprint(hit.fingerprint, fingerprint)) return hit.episodes.slice();
	if (!hit) {
		const loaded = loadSnapshotOutcomes(paths, fingerprint);
		if (loaded) {
			const after = eventFingerprint(paths.events);
			if (after && sameFingerprint(after, fingerprint)) {
					outcomeCache.set(key, {
						fingerprint,
						episodes: loaded.episodes,
						validEnd: loaded.validEnd,
						sequence: loaded.sequence,
						lastHash: loaded.lastHash,
						episodeLocations: loaded.episodeLocations,
					});
					if (
						loaded.validEnd === fingerprint.size &&
						loaded.sequence - loaded.snapshotSequence >= SNAPSHOT_REFRESH_FRAMES
					) {
						writeSnapshot(
							home,
							paths,
							fingerprint,
							loaded.sequence,
							loaded.lastHash,
							loaded.validEnd,
							loaded.episodes,
							loaded.episodeLocations,
						);
					}
					return loaded.episodes.slice();
			}
		}
	}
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
			const episodeLocations = hit.episodeLocations ? new Map(hit.episodeLocations) : undefined;
			let lineOffset = hit.validEnd;
			for (const line of lines) {
				const frame = verifiedFrame(line, sequence + 1, lastHash);
				episodes.push(frame.episode);
				const lineBytes = Buffer.byteLength(line);
				episodeLocations?.set(frame.episode.episodeId, {
					offset: lineOffset,
					length: lineBytes,
				});
				lineOffset += lineBytes + 1;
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
				outcomeCache.set(key, { fingerprint, episodes, validEnd, sequence, lastHash, episodeLocations });
				if (episodeLocations) {
					verifiedTailCache.set(cacheKey, {
						sequence,
						hash: lastHash,
						offset: validEnd,
						fingerprint,
						episodeLocations,
					});
				}
				return episodes.slice();
			}
		} catch {
			// The tail does not continue the verified chain: fall through and
			// verify the whole log, which reports the real error if there is one.
		}
	}
	const parsed = streamFrames(paths.events, true);
	const after = eventFingerprint(paths.events);
	if (after && sameFingerprint(after, fingerprint)) {
		outcomeCache.set(key, {
			fingerprint,
			episodes: parsed.episodes,
			validEnd: parsed.validEnd,
			sequence: parsed.sequence,
			lastHash: parsed.lastHash,
			episodeLocations: parsed.episodeLocations,
		});
		const currentTail = verifiedTailCache.get(cacheKey);
		if (!currentTail || !cacheStillAuthoritative(home, paths, currentTail)) {
			verifiedTailCache.set(cacheKey, {
				sequence: parsed.sequence,
				hash: parsed.lastHash,
				offset: parsed.validEnd,
				fingerprint,
				episodeLocations: parsed.episodeLocations,
			});
		}
		if (parsed.validEnd === fingerprint.size) {
			writeSnapshot(
				home,
				paths,
				fingerprint,
				parsed.sequence,
				parsed.lastHash,
				parsed.validEnd,
				parsed.episodes,
				parsed.episodeLocations,
			);
		}
	}
	return parsed.episodes.slice();
}
