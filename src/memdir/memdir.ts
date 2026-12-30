// Persistent memory loaded into the system prompt. Only regular, non-symlink
// files owned by the memory directory are eligible; writes use atomic replace
// so an existing symlink can never redirect a model-authorized write.
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { scanInjection } from "../agent/input-guard.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";

export function memoryDir(homeDir: string = runtimeHome()): string {
	return join(homeDir, ".svelka", "memory");
}

const MAX_MEMORY_BYTES = 1_000_000;

export function sanitizeMemoryName(name: string): string | null {
	let slug = name.trim();
	if (slug.toLowerCase().endsWith(".md")) slug = slug.slice(0, -3);
	if (!slug || slug.length > 100) return null;
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(slug)) return null;
	if (slug.includes("..")) return null;
	return slug;
}

export interface MemoryEntry {
	name: string;
	path: string;
	preview: string;
	revision: string;
	tier: MemoryTier;
}

export type MemoryTier = "semantic" | "procedural";

function tierDirName(tier: MemoryTier): string {
	return tier === "procedural" ? "procedural" : "memory";
}

export function memoryTierDir(
	tier: MemoryTier,
	homeDir: string = runtimeHome(),
): string {
	return join(homeDir, ".svelka", tierDirName(tier));
}

function isRegularFile(path: string): boolean {
	try {
		const stats = lstatSync(path);
		return stats.isFile() && !stats.isSymbolicLink();
	} catch {
		return false;
	}
}

function isDir(path: string): boolean {
	try {
		const stats = lstatSync(path);
		return stats.isDirectory() && !stats.isSymbolicLink();
	} catch {
		return false;
	}
}

export function writeMemory(
	name: string,
	content: string,
	homeDir: string = runtimeHome(),
	tier: MemoryTier = "semantic",
	expectedRevision?: string,
): { ok: true; path: string; name: string } | { ok: false; error: string } {
	const slug = sanitizeMemoryName(name);
	if (!slug) {
		return {
			ok: false,
			error:
				"invalid memory name: use letters, digits, '.', '-', '_', starting with a letter or digit (no slashes, no '..', no leading dot)",
		};
	}
	const body = content.trim();
	if (!body) return { ok: false, error: "memory content is empty" };
	const injection = scanInjection(body);
	if (injection.flagged) {
		return {
			ok: false,
			error: `memory content rejected: unsafe control language (${injection.categories.join(", ")})`,
		};
	}
	if (Buffer.byteLength(body, "utf8") > MAX_MEMORY_BYTES) {
		return { ok: false, error: `memory content exceeds ${MAX_MEMORY_BYTES} bytes` };
	}
	const dir = memoryTierDir(tier, homeDir);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = join(dir, `${slug}.md`);
		return withDirLock(join(dir, ".write.lock"), () => {
			const current = isRegularFile(path) ? readFileSync(path, "utf8") : null;
			const next = `${body}\n`;
			if (current === next) return { ok: true as const, path, name: slug };
			const revision = current === null ? undefined : memoryRevision(current);
			if ((current !== null || expectedRevision !== undefined) && expectedRevision !== revision) {
				return { ok: false as const, error: "memory conflict: list memories and pass the current expectedRevision before replacing this fact" };
			}
			// Atomic rename replaces a pre-existing symlink itself, never its target.
			atomicWriteFile(path, next);
			updateMemdirIndexEntry(homeDir, tier, `${slug}.md`, path, next);
			return { ok: true as const, path, name: slug };
		});
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function memoryRevision(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

const MEMDIR_INDEX_FILE = ".memdir-index.json";
const MEMDIR_INDEX_VERSION = 2;
const MAX_MEMDIR_INDEX_BYTES = 32 * 1024 * 1024;
const SMALL_MEMDIR_LIVE_THRESHOLD = 128;
const MAX_MEMDIR_CACHE_HOMES = 16;

interface MemdirIndexRecord {
	name: string;
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	ino: number;
	preview: string;
	revision: string;
}

interface MemdirTierState {
	dirMtimeMs: number;
	dirCtimeMs: number;
	records: Map<string, MemdirIndexRecord>;
}

interface MemdirHomeState {
	procedural?: MemdirTierState;
	semantic?: MemdirTierState;
}

const memdirIndexCache = new Map<string, MemdirHomeState>();

function memdirIndexPath(homeDir: string): string {
	return join(homeDir, ".svelka", MEMDIR_INDEX_FILE);
}

function getOrCreateHomeCache(homeDir: string): MemdirHomeState {
	let state = memdirIndexCache.get(homeDir);
	if (state) return state;
	if (memdirIndexCache.size >= MAX_MEMDIR_CACHE_HOMES) {
		const oldest = memdirIndexCache.keys().next().value;
		if (oldest !== undefined) memdirIndexCache.delete(oldest);
	}
	state = loadMemdirIndexFromDisk(homeDir) ?? {};
	memdirIndexCache.set(homeDir, state);
	return state;
}

function parseTierState(raw: unknown): MemdirTierState | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as { dirMtimeMs?: unknown; dirCtimeMs?: unknown; files?: unknown };
	if (typeof obj.dirMtimeMs !== "number" || !Number.isFinite(obj.dirMtimeMs)) return undefined;
	if (typeof obj.dirCtimeMs !== "number" || !Number.isFinite(obj.dirCtimeMs)) return undefined;
	if (!obj.files || typeof obj.files !== "object" || Array.isArray(obj.files)) return undefined;
	const records = new Map<string, MemdirIndexRecord>();
	for (const [fileName, value] of Object.entries(obj.files as Record<string, unknown>)) {
		if (!fileName.toLowerCase().endsWith(".md") || fileName.includes("/") || fileName.includes("\\")) continue;
		if (!value || typeof value !== "object") continue;
		const rec = value as Partial<MemdirIndexRecord>;
		if (
			typeof rec.name !== "string" ||
			typeof rec.mtimeMs !== "number" || !Number.isFinite(rec.mtimeMs) ||
			typeof rec.ctimeMs !== "number" || !Number.isFinite(rec.ctimeMs) ||
			typeof rec.size !== "number" || !Number.isFinite(rec.size) || rec.size < 0 ||
			typeof rec.ino !== "number" || !Number.isFinite(rec.ino) ||
			typeof rec.preview !== "string" ||
			typeof rec.revision !== "string" || rec.revision.length !== 64
		) {
			continue;
		}
		records.set(fileName, {
			name: rec.name,
			mtimeMs: rec.mtimeMs,
			ctimeMs: rec.ctimeMs,
			size: rec.size,
			ino: rec.ino,
			preview: rec.preview,
			revision: rec.revision,
		});
	}
	return { dirMtimeMs: obj.dirMtimeMs, dirCtimeMs: obj.dirCtimeMs, records };
}

function loadMemdirIndexFromDisk(homeDir: string): MemdirHomeState | undefined {
	const idxPath = memdirIndexPath(homeDir);
	let st: Stats;
	try {
		st = lstatSync(idxPath);
	} catch {
		return undefined;
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MEMDIR_INDEX_BYTES) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(readFileSync(idxPath, "utf8")) as {
			v?: unknown;
			tiers?: { procedural?: unknown; semantic?: unknown };
		};
		if (!parsed || parsed.v !== MEMDIR_INDEX_VERSION || !parsed.tiers || typeof parsed.tiers !== "object") {
			return undefined;
		}
		const state: MemdirHomeState = {};
		const proc = parseTierState(parsed.tiers.procedural);
		if (proc) state.procedural = proc;
		const sem = parseTierState(parsed.tiers.semantic);
		if (sem) state.semantic = sem;
		return state;
	} catch {
		return undefined;
	}
}

function serializeTierState(state: MemdirTierState | undefined): { dirMtimeMs: number; dirCtimeMs: number; files: Record<string, MemdirIndexRecord> } | undefined {
	if (!state) return undefined;
	const files: Record<string, MemdirIndexRecord> = {};
	for (const [k, v] of state.records) {
		files[k] = v;
	}
	return { dirMtimeMs: state.dirMtimeMs, dirCtimeMs: state.dirCtimeMs, files };
}

function saveMemdirIndexToDisk(homeDir: string, state: MemdirHomeState): void {
	const base = join(homeDir, ".svelka");
	if (!isDir(base)) return;
	const idxPath = memdirIndexPath(homeDir);
	const tmp = `${idxPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(
			tmp,
			JSON.stringify({
				v: MEMDIR_INDEX_VERSION,
				tiers: {
					procedural: serializeTierState(state.procedural),
					semantic: serializeTierState(state.semantic),
				},
			}),
			{ encoding: "utf8", mode: 0o600 },
		);
		renameSync(tmp, idxPath);
		chmodSync(idxPath, 0o600);
	} catch {
		try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
	}
}

function updateMemdirIndexEntry(
	homeDir: string,
	tier: MemoryTier,
	fileName: string,
	path: string,
	content: string,
): void {
	const state = memdirIndexCache.get(homeDir);
	const tierState = state?.[tier];
	if (!tierState) return;
	try {
		const stats = lstatSync(path);
		if (!stats.isFile() || stats.isSymbolicLink()) return;
		const dir = memoryTierDir(tier, homeDir);
		const dirStats = lstatSync(dir);
		tierState.dirMtimeMs = dirStats.mtimeMs;
		tierState.dirCtimeMs = dirStats.ctimeMs;
		tierState.records.set(fileName, {
			name: fileName.slice(0, -3),
			mtimeMs: stats.mtimeMs,
			ctimeMs: stats.ctimeMs,
			size: stats.size,
			ino: stats.ino,
			preview: content.trim().split("\n")[0]?.slice(0, 100) ?? "",
			revision: memoryRevision(content),
		});
		saveMemdirIndexToDisk(homeDir, state);
	} catch {
		// ignore best-effort cache update
	}
}

function removeMemdirIndexEntry(homeDir: string, tier: MemoryTier, fileName: string): void {
	const state = memdirIndexCache.get(homeDir);
	const tierState = state?.[tier];
	if (!tierState) return;
	tierState.records.delete(fileName);
	try {
		const dir = memoryTierDir(tier, homeDir);
		const dirStats = lstatSync(dir);
		tierState.dirMtimeMs = dirStats.mtimeMs;
		tierState.dirCtimeMs = dirStats.ctimeMs;
		saveMemdirIndexToDisk(homeDir, state);
	} catch {
		// ignore
	}
}

function isRegularMdDirent(dir: string, entry: import("node:fs").Dirent): boolean {
	if (entry.isSymbolicLink()) return false;
	if (entry.isFile()) return true;
	if (
		entry.isDirectory() ||
		entry.isFIFO() ||
		entry.isSocket() ||
		entry.isCharacterDevice() ||
		entry.isBlockDevice()
	) {
		return false;
	}
	return isRegularFile(join(dir, entry.name));
}

export function listMemory(homeDir: string = runtimeHome()): MemoryEntry[] {
	const out: MemoryEntry[] = [];
	const homeState = getOrCreateHomeCache(homeDir);
	let indexDirty = false;

	for (const tier of ["procedural", "semantic"] as const) {
		const dir = memoryTierDir(tier, homeDir);
		let dirStat: Stats;
		try {
			dirStat = lstatSync(dir);
		} catch {
			continue;
		}
		if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

		let dirents: import("node:fs").Dirent[];
		try {
			dirents = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}

		const regularNames: string[] = [];
		for (const entry of dirents) {
			if (!entry.name.toLowerCase().endsWith(".md")) continue;
			if (!isRegularMdDirent(dir, entry)) continue;
			regularNames.push(entry.name);
		}
		regularNames.sort();

		const cachedTier = homeState[tier];
		if (
			regularNames.length > SMALL_MEMDIR_LIVE_THRESHOLD &&
			cachedTier &&
			cachedTier.dirMtimeMs === dirStat.mtimeMs &&
			cachedTier.dirCtimeMs === dirStat.ctimeMs &&
			cachedTier.records.size === regularNames.length
		) {
			let allHit = true;
			const tierEntries: MemoryEntry[] = [];
			for (const fileName of regularNames) {
				const rec = cachedTier.records.get(fileName);
				if (!rec) {
					allHit = false;
					break;
				}
				tierEntries.push({
					name: rec.name,
					path: join(dir, fileName),
					preview: rec.preview,
					revision: rec.revision,
					tier,
				});
			}
			if (allHit) {
				out.push(...tierEntries);
				continue;
			}
		}

		const nextRecords = new Map<string, MemdirIndexRecord>();
		for (const fileName of regularNames) {
			const path = join(dir, fileName);
			let stats: Stats;
			try {
				stats = lstatSync(path);
			} catch {
				continue;
			}
			if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_MEMORY_BYTES) {
				continue;
			}
			const prev = cachedTier?.records.get(fileName);
			if (
				prev &&
				prev.mtimeMs === stats.mtimeMs &&
				prev.ctimeMs === stats.ctimeMs &&
				prev.size === stats.size &&
				prev.ino === stats.ino
			) {
				nextRecords.set(fileName, prev);
				out.push({
					name: prev.name,
					path,
					preview: prev.preview,
					revision: prev.revision,
					tier,
				});
				continue;
			}
			let preview = "";
			let revision = "";
			try {
				const content = readFileSync(path, "utf8");
				preview = content.trim().split("\n")[0]?.slice(0, 100) ?? "";
				revision = memoryRevision(content);
			} catch {
				continue;
			}
			const name = fileName.slice(0, -3);
			const rec: MemdirIndexRecord = {
				name,
				mtimeMs: stats.mtimeMs,
				ctimeMs: stats.ctimeMs,
				size: stats.size,
				ino: stats.ino,
				preview,
				revision,
			};
			nextRecords.set(fileName, rec);
			indexDirty = true;
			out.push({ name, path, preview, revision, tier });
		}

		if (
			!cachedTier ||
			cachedTier.dirMtimeMs !== dirStat.mtimeMs ||
			cachedTier.dirCtimeMs !== dirStat.ctimeMs ||
			cachedTier.records.size !== nextRecords.size
		) {
			indexDirty = true;
		}
		homeState[tier] = {
			dirMtimeMs: dirStat.mtimeMs,
			dirCtimeMs: dirStat.ctimeMs,
			records: nextRecords,
		};
	}

	if (indexDirty) {
		saveMemdirIndexToDisk(homeDir, homeState);
	}
	return out;
}

export function deleteMemory(
	name: string,
	homeDir: string = runtimeHome(),
	expectedRevision?: string,
	targetTier?: MemoryTier,
): { ok: true; deleted: boolean } | { ok: false; error: string } {
	const slug = sanitizeMemoryName(name);
	if (!slug) return { ok: false, error: "invalid memory name" };
	for (const tier of targetTier ? [targetTier] : ["procedural", "semantic"] as const) {
		const dir = memoryTierDir(tier, homeDir);
		if (!isDir(dir)) continue;
		const path = join(dir, `${slug}.md`);
		try {
			const result = withDirLock(join(dir, ".write.lock"), () => {
				if (!isRegularFile(path)) return null;
				const revision = memoryRevision(readFileSync(path, "utf8"));
				if (revision !== expectedRevision) {
					return { ok: false as const, error: "memory conflict: list memories and pass the current expectedRevision before deleting this fact" };
				}
				rmSync(path, { force: true });
				removeMemdirIndexEntry(homeDir, tier, `${slug}.md`);
				return { ok: true as const, deleted: true };
			});
			if (result) return result;
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
	return { ok: true, deleted: false };
}

export async function loadMemoryPrompt(
	homeDir: string = runtimeHome(),
): Promise<string | null> {
	const base = join(homeDir, ".svelka");
	const rawBudget = nakataEnv("MEMORY_BUDGET")?.trim();
	const parsedBudget = rawBudget ? Number(rawBudget) : 4_000;
	const budget =
		Number.isFinite(parsedBudget) && parsedBudget >= 0
			? parsedBudget === 0
				? 0
				: Math.max(1, Math.floor(parsedBudget))
			: 4_000;
	const useBudget = budget > 0;

	const collectTierFiles = (dir: string): string[] => {
		if (!isDir(dir)) return [];
		try {
			const names: string[] = [];
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (!entry.name.endsWith(".md")) continue;
				if (entry.isSymbolicLink()) continue;
				if (
					entry.isDirectory() ||
					entry.isFIFO() ||
					entry.isSocket() ||
					entry.isCharacterDevice() ||
					entry.isBlockDevice()
				) {
					continue;
				}
				names.push(entry.name);
			}
			names.sort();
			return names.map((name) => join(dir, name));
		} catch {
			return [];
		}
	};

	const semanticFiles: string[] = [];
	const single = join(base, "memory.md");
	if (isRegularFile(single)) semanticFiles.push(single);
	semanticFiles.push(...collectTierFiles(join(base, "memory")));
	const proceduralFiles: string[] = collectTierFiles(join(base, "procedural"));

	const readCapped = (path: string): string | null => {
		try {
			const stats = lstatSync(path);
			if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_MEMORY_BYTES) {
				return null;
			}
			const content = readFileSync(path, "utf8").trim();
			if (!content) return null;
			// Legacy files predate the write-time guard. Never promote stored
			// prompt-control language into the system role on read.
			if (scanInjection(content).flagged) return null;
			return content;
		} catch {
			return null;
		}
	};

	const calibration =
		"Memory rules:\n" +
		"- File only what a future session would want primed: durable identities, preferences, decisions, recurring workflow facts.\n" +
		"- Never store one-off task state, passwords, tokens, or private data. A fact implied by something already stored or by the conversation is not new material; do not re-file it.\n" +
		"- Fetch results stay in your answer, not in memory: anything web search or a tool retrieved is re-queryable, so it is re-derivable; memory is for what is not re-queryable (the user's own stated facts and decisions).\n" +
		"- Calibrate claims to evidence: one mention earns \"mentioned once\", not \"is an enthusiast\"; never upgrade a single mention into a generalization.\n" +
		"- Correct an old entry in place instead of appending a duplicate.\n" +
		"- Horizon test: would this line still be true and worth reading a month from now in a conversation about something else? If not, leave it out.";
	let remaining = useBudget ? budget - calibration.length - 2 : Infinity;
	const parts: string[] = [];
	const truncation = "\n[…truncated by NAKATA_MEMORY_BUDGET…]";
	const drain = (files: string[], header: string): void => {
		let section = "";
		for (const path of files) {
			const prefix = section
				? "\n\n"
				: `${parts.length ? "\n\n" : ""}${header}\n\n`;
			const available = remaining - prefix.length;
			if (available <= truncation.length) break;
			const content = readCapped(path);
			if (!content) continue;
			const clipped = content.length > available;
			const body = clipped
				? content.slice(0, available - truncation.length) + truncation
				: content;
			section += prefix + body;
			remaining -= prefix.length + body.length;
			if (clipped) break;
		}
		if (section) parts.push(section);
	};
	drain(proceduralFiles, "# Procedural Memory");
	drain(semanticFiles, "# Memory");
	return parts.length ? `${parts.join("")}\n\n${calibration}` : null;
}
