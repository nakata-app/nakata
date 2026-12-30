import {
	closeSync,
	constants,
	type Dirent,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	type Stats,
	statSync,
} from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";

export type RecordCache<T> = Map<string, { stamp: string; record: T }>;

export const RECORD_INDEX_VERSION = 2;

export function statStamp(st: Pick<Stats, "mtimeMs" | "ctimeMs" | "size" | "ino">): string {
	return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
}

interface DiskIndex<T> {
	version: number;
	entries: Record<string, { stamp: string; record: T }>;
}

interface DirIndexState<T> {
	entries: Map<
		string,
		{
			mtimeMs: number;
			ctimeMs: number;
			size: number;
			ino: number;
			stamp: string;
			record: T;
			gen: number;
		}
	>;
	snapshot: readonly T[];
	hasSnapshot: boolean;
	version: number;
	gen: number;
}

export interface IndexedRecordCache<T> {
	readonly dirs: Map<string, DirIndexState<T>>;
}

export interface ReadIndexedOptions<T> {
	dir: string;
	indexPath: string;
	read: (path: string) => T;
	cache: IndexedRecordCache<T>;
	rejectSymlinkEntries?: boolean;
	symlinkErrorPrefix?: string;
	onEntry?: (fileName: string, fullPath: string) => void;
}

const recordStampMap = new WeakMap<object, string>();

export function createIndexedRecordCache<T>(): IndexedRecordCache<T> {
	return { dirs: new Map() };
}

export function getRecordStamp(record: object): string | undefined {
	return recordStampMap.get(record);
}

export function getIndexedCacheVersion<T>(cache: IndexedRecordCache<T>, dir: string): number {
	return cache.dirs.get(dir)?.version ?? 0;
}

function symlinkError(prefix: string, path: string): Error {
	return new Error(`${prefix} refuses symlink: ${path}`);
}

function isSymlinkMessage(error: unknown): boolean {
	return error instanceof Error && error.message.includes("symlink");
}

function readDiskIndex<T>(indexPath: string, prefix: string): DiskIndex<T> | null {
	const idxStat = lstatSync(indexPath, { throwIfNoEntry: false });
	if (!idxStat) return null;
	if (idxStat.isSymbolicLink()) throw symlinkError(prefix, indexPath);
	if (!idxStat.isFile()) return null;

	let fd: number | undefined;
	try {
		fd = openSync(indexPath, constants.O_RDONLY | constants.O_NOFOLLOW);
		if (!fstatSync(fd).isFile()) return null;
		const parsed = JSON.parse(readFileSync(fd, "utf8")) as Partial<DiskIndex<T>>;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			parsed.version !== RECORD_INDEX_VERSION ||
			!parsed.entries ||
			typeof parsed.entries !== "object" ||
			Array.isArray(parsed.entries)
		) {
			return null;
		}
		return parsed as DiskIndex<T>;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ELOOP") throw symlinkError(prefix, indexPath);
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function writeDiskIndex<T>(
	indexPath: string,
	entries: Map<
		string,
		{
			mtimeMs: number;
			ctimeMs: number;
			size: number;
			ino: number;
			stamp: string;
			record: T;
			gen: number;
		}
	>,
): void {
	const payload: Record<string, { stamp: string; record: T }> = {};
	for (const [name, entry] of entries) {
		payload[name] = { stamp: entry.stamp, record: entry.record };
	}
	try {
		atomicWriteFile(indexPath, JSON.stringify({ version: RECORD_INDEX_VERSION, entries: payload }));
	} catch (error) {
		if (isSymlinkMessage(error)) throw error;
	}
}

export function readJsonRecordsIndexed<T extends object>(
	options: ReadIndexedOptions<T>,
): readonly T[] {
	const {
		dir,
		indexPath,
		read,
		cache,
		rejectSymlinkEntries = false,
		symlinkErrorPrefix = "record store",
		onEntry,
	} = options;

	let dirState = cache.dirs.get(dir);
	const dirStat = lstatSync(dir, { throwIfNoEntry: false });
	if (!dirStat) {
		if (dirState && (dirState.entries.size > 0 || dirState.hasSnapshot)) {
			dirState.entries.clear();
			dirState.snapshot = [];
			dirState.hasSnapshot = false;
			dirState.version += 1;
		}
		return [];
	}
	if (dirStat.isSymbolicLink() && rejectSymlinkEntries) {
		throw symlinkError(symlinkErrorPrefix, dir);
	}

	let dirents: Dirent[];
	try {
		dirents = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			if (dirState && (dirState.entries.size > 0 || dirState.hasSnapshot)) {
				dirState.entries.clear();
				dirState.snapshot = [];
				dirState.hasSnapshot = false;
				dirState.version += 1;
			}
			return [];
		}
		throw error;
	}

	if (!dirState) {
		dirState = { entries: new Map(), snapshot: [], hasSnapshot: false, version: 0, gen: 0 };
		cache.dirs.set(dir, dirState);
	}
	const gen = (dirState.gen += 1);

	const idxStat = lstatSync(indexPath, { throwIfNoEntry: false });
	if (idxStat?.isSymbolicLink()) {
		throw symlinkError(symlinkErrorPrefix, indexPath);
	}

	// Only consult the disk index when in-memory cache is cold (or misses occur).
	let diskIndex: DiskIndex<T> | null | undefined;
	let diskIndexChecked = false;
	const ensureDiskIndex = (): DiskIndex<T> | null => {
		if (!diskIndexChecked) {
			diskIndexChecked = true;
			diskIndex = idxStat ? readDiskIndex<T>(indexPath, symlinkErrorPrefix) : null;
		}
		return diskIndex ?? null;
	};

	const prefix = dir.endsWith("/") ? dir : `${dir}/`;
	const records: T[] = [];
	let seenCount = 0;
	let changed = !dirState.hasSnapshot;
	let indexDirty = false;

	for (let i = 0; i < dirents.length; i++) {
		const entry = dirents[i]!;
		const name = entry.name;
		if (!name.endsWith(".json")) continue;
		const fullPath = `${prefix}${name}`;
		if (entry.isSymbolicLink()) {
			if (rejectSymlinkEntries) throw symlinkError(symlinkErrorPrefix, fullPath);
			continue;
		}
		const st = lstatSync(fullPath, { throwIfNoEntry: false });
		if (!st) continue;
		if (st.isSymbolicLink()) {
			if (rejectSymlinkEntries) throw symlinkError(symlinkErrorPrefix, fullPath);
			continue;
		}
		if (!st.isFile()) continue;

		if (onEntry) onEntry(name, fullPath);

		seenCount += 1;
		const mtimeMs = st.mtimeMs;
		const ctimeMs = st.ctimeMs;
		const size = st.size;
		const ino = st.ino;

		const memHit = dirState.entries.get(name);
		if (
			memHit &&
			memHit.mtimeMs === mtimeMs &&
			memHit.ctimeMs === ctimeMs &&
			memHit.size === size &&
			memHit.ino === ino
		) {
			memHit.gen = gen;
			records.push(memHit.record);
			continue;
		}

		const stamp = statStamp(st);
		changed = true;
		const loadedDiskIndex = ensureDiskIndex();
		const diskHit = loadedDiskIndex?.entries[name];
		if (
			diskHit &&
			typeof diskHit.stamp === "string" &&
			diskHit.stamp === stamp &&
			diskHit.record &&
			typeof diskHit.record === "object" &&
			!Array.isArray(diskHit.record)
		) {
			const record = diskHit.record;
			recordStampMap.set(record, stamp);
			dirState.entries.set(name, { mtimeMs, ctimeMs, size, ino, stamp, record, gen });
			records.push(record);
			continue;
		}

		let record: T;
		try {
			record = read(fullPath);
		} catch (error) {
			if (isSymlinkMessage(error)) throw error;
			seenCount -= 1;
			continue;
		}
		recordStampMap.set(record, stamp);
		dirState.entries.set(name, { mtimeMs, ctimeMs, size, ino, stamp, record, gen });
		records.push(record);
		indexDirty = true;
	}

	if (seenCount !== dirState.entries.size) {
		for (const [existing, entry] of dirState.entries) {
			if (entry.gen !== gen) {
				dirState.entries.delete(existing);
				changed = true;
				indexDirty = true;
			}
		}
	}

	if (!indexDirty && diskIndexChecked) {
		if (!diskIndex) {
			if (records.length > 0 || existsSync(indexPath)) indexDirty = true;
		} else {
			for (const key of Object.keys(diskIndex.entries)) {
				const entry = dirState.entries.get(key);
				if (!entry || entry.gen !== gen) {
					indexDirty = true;
					break;
				}
			}
		}
	}

	if (indexDirty && (dirState.entries.size > 0 || existsSync(indexPath))) {
		writeDiskIndex(indexPath, dirState.entries);
	}

	if (changed) {
		dirState.snapshot = records;
		dirState.hasSnapshot = true;
		dirState.version += 1;
	}

	return dirState.snapshot;
}

export async function primeJsonRecordsIndexed<T extends object>(
	options: ReadIndexedOptions<T>,
): Promise<void> {
	readJsonRecordsIndexed(options);
}

export function readJsonRecordsCached<T>(
	dir: string,
	read: (path: string) => T,
	cache: RecordCache<T>,
): T[] {
	const seen = new Set<string>();
	const records = readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => {
			const path = join(dir, name);
			try {
				const st = statSync(path);
				const stamp = `${st.mtimeMs}:${st.size}`;
				seen.add(path);
				const hit = cache.get(path);
				if (hit?.stamp === stamp) return [hit.record];
				const record = read(path);
				cache.set(path, { stamp, record });
				return [record];
			} catch {
				return [];
			}
		});
	for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
	return records;
}

export async function primeJsonRecordsCache<T>(
	dir: string,
	parse: (raw: string) => T,
	cache: RecordCache<T>,
): Promise<void> {
	let names: string[];
	try {
		names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
	} catch {
		return;
	}
	for (const name of names) {
		const path = join(dir, name);
		try {
			const info = await stat(path);
			const stamp = `${info.mtimeMs}:${info.size}`;
			if (cache.get(path)?.stamp === stamp) continue;
			const record = parse(await readFile(path, "utf8"));
			cache.set(path, { stamp, record });
		} catch {
			continue;
		}
	}
}
