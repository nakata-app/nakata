// Taste portability: move learned personal preferences between machines as a
// single local file. No remote, no push/pull. Export re-runs the same privacy
// gate the store enforces at ingest (secrets/paths/code/URLs/emails plus
// control-language), so nothing private can leave even if a future store
// format change lets it in. Import treats the file as untrusted input and
// re-gates every item before it reaches the compiler.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { CorrectionCompiler, CorrectionInputError, preferenceTextIsSafe } from "./compiler.ts";
import { CONTROL_LANGUAGE } from "./observer.ts";
import { readCorrectionState } from "./store.ts";
import { ONTOLOGY_CLASSES, type CorrectionStoreOptions, type OntologyClass } from "./types.ts";

export interface TasteItem {
	ontology: OntologyClass;
	topic: string;
	statement: string;
	conflictKey?: string;
	polarity?: string;
	promoted: boolean;
	/** Optional v1 extension: inference-only candidates must not gain verification on import. */
	inferred?: boolean;
}
export interface TasteFile { version: 1; kind: "svelka-taste"; exportedAt: number; items: TasteItem[] }
export interface TasteExportResult { path: string; exported: number; skippedUnsafe: number }
export interface TasteImportResult {
	total: number;
	imported: number;
	duplicate: number;
	promoted: number;
	skippedUnsafe: number;
	skippedInvalid: number;
}

const MAX_ITEMS = 500;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const INFERRED_SOURCES = new Set(["model_reported", "adaptive_inference", "git_history", "historical_session", "imported_session"]);

export function defaultTastePath(home: string = runtimeHome()): string {
	return join(home, ".svelka", "taste.json");
}

function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function exportSafe(value: string): boolean {
	return preferenceTextIsSafe(value) && !CONTROL_LANGUAGE.test(value);
}

function itemFields(item: { topic: string; statement: string; conflictKey?: string; polarity?: string }): string[] {
	return [item.topic, item.statement, ...(item.conflictKey !== undefined ? [item.conflictKey, item.polarity ?? ""] : [])];
}

function canonicalIdentity(value: string): string {
	return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function importSessionId(item: TasteItem): string {
	// Match the compiler's personal candidate identity. A candidate must keep the
	// same import session even when the surrounding file is reformatted, reordered,
	// or bundled differently; otherwise packaging changes can manufacture quorum.
	const candidateKey = createHash("sha256").update([
		item.ontology,
		"personal",
		"",
		canonicalIdentity(item.topic),
		canonicalIdentity(item.statement),
	].join("\0")).digest("hex");
	return `taste-import:${candidateKey}`;
}

function syncDir(path: string): void {
	try {
		const fd = openSync(path, "r");
		try { fsyncSync(fd); } finally { closeSync(fd); }
	} catch {
		// Directory fsync is not supported on every platform; file fsync + atomic
		// rename still preserves the previous complete export on ordinary failure.
	}
}

function atomicWriteTaste(target: string, content: string): void {
	const dir = dirname(target);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, content);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, target);
		chmodSync(target, 0o600);
		syncDir(dir);
	} catch (error) {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
		try { rmSync(temp, { force: true }); } catch { /* best effort */ }
		throw error;
	}
}

function readTasteFileBounded(target: string): string {
	const fd = openSync(target, "r");
	try {
		// Read through a fixed MAX+1 buffer instead of stat-then-readFile. A file
		// that grows after opening can never force an unbounded allocation/read; the
		// extra byte is enough to detect and reject oversize input deterministically.
		const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const count = readSync(fd, buffer, offset, buffer.length - offset, null);
			if (count === 0) break;
			offset += count;
		}
		if (offset > MAX_FILE_BYTES) throw new Error(`taste file is too large (max ${MAX_FILE_BYTES} bytes)`);
		return buffer.subarray(0, offset).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * Personal-scope learned preferences only. Session ids, project ids, evidence,
 * digests, and everything project- or global-scoped never leave the store.
 */
export function exportTaste(path: string, o?: CorrectionStoreOptions): TasteExportResult {
	const state = readCorrectionState(o);
	const items: TasteItem[] = [];
	let skippedUnsafe = 0;
	for (const c of state.candidates) {
		if (c.scope !== "personal" || (c.status !== "promoted" && c.status !== "candidate")) continue;
		if (!c.topic || !c.statement) continue;
		if (!itemFields({ topic: c.topic, statement: c.statement, ...(c.conflictKey ? { conflictKey: c.conflictKey, polarity: c.polarity } : {}) }).every(exportSafe)) {
			skippedUnsafe++;
			continue;
		}
		const inferenceOnly = c.status === "candidate" && c.evidenceIds.length > 0 && c.evidenceIds.every((id) => {
			const source = state.evidenceIndex[id]?.evidence.source;
			return source !== undefined && INFERRED_SOURCES.has(source);
		});
		items.push({
			ontology: c.ontology,
			topic: c.topic,
			statement: c.statement,
			...(c.conflictKey ? { conflictKey: c.conflictKey, polarity: c.polarity } : {}),
			promoted: c.status === "promoted",
			...(inferenceOnly ? { inferred: true } : {}),
		});
	}
	// Export and import must share the same resource contract. Never emit a file
	// that Svelka itself will reject, and never silently drop learned preferences
	// just to fit the portability envelope.
	if (items.length > MAX_ITEMS) throw new Error(`taste export has too many items (max ${MAX_ITEMS})`);
	const file: TasteFile = { version: 1, kind: "svelka-taste", exportedAt: Date.now(), items };
	const content = `${JSON.stringify(file, null, 2)}\n`;
	if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) throw new Error(`taste export is too large (max ${MAX_FILE_BYTES} bytes)`);
	const target = resolve(path);
	atomicWriteTaste(target, content);
	return { path: target, exported: items.length, skippedUnsafe };
}

function validItem(v: unknown): v is TasteItem {
	if (!isObject(v) || !ONTOLOGY_CLASSES.includes(v.ontology as OntologyClass)) return false;
	if (typeof v.topic !== "string" || !v.topic.trim() || v.topic.length > 100) return false;
	if (typeof v.statement !== "string" || !v.statement.trim() || v.statement.length > 500) return false;
	if ((v.conflictKey === undefined) !== (v.polarity === undefined)) return false;
	if (v.conflictKey !== undefined && (typeof v.conflictKey !== "string" || typeof v.polarity !== "string" || v.conflictKey.length > 100 || v.polarity.length > 100)) return false;
	if (v.inferred !== undefined && typeof v.inferred !== "boolean") return false;
	return typeof v.promoted === "boolean" && !(v.promoted === true && v.inferred === true);
}

/**
 * Import a taste file into the local store. Idempotent by candidate identity:
 * repackaging the same candidate cannot create another verified session.
 * Promoted items re-promote immediately (explicit_correction), ordinary candidates
 * enter as verified_behavior, while inference-only candidates remain unverified
 * adaptive_inference and therefore cannot promote themselves.
 */
export function importTaste(path: string, o?: CorrectionStoreOptions): TasteImportResult {
	const target = resolve(path);
	const raw = readTasteFileBounded(target);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("taste file is not valid JSON");
	}
	if (!isObject(parsed) || parsed.version !== 1 || parsed.kind !== "svelka-taste" || !Array.isArray(parsed.items)) {
		throw new Error("taste file schema is invalid");
	}
	if (parsed.items.length > MAX_ITEMS) throw new Error(`taste file has too many items (max ${MAX_ITEMS})`);
	const compiler = new CorrectionCompiler(o);
	const result: TasteImportResult = { total: parsed.items.length, imported: 0, duplicate: 0, promoted: 0, skippedUnsafe: 0, skippedInvalid: 0 };
	for (const item of parsed.items) {
		if (!validItem(item)) {
			result.skippedInvalid++;
			continue;
		}
		if (!itemFields(item).every(exportSafe)) {
			result.skippedUnsafe++;
			continue;
		}
		try {
			const source = item.promoted ? "explicit_correction" as const : item.inferred ? "adaptive_inference" as const : "verified_behavior" as const;
			const observed = compiler.observe({
				sessionId: importSessionId(item),
				source,
				ontology: item.ontology,
				scope: "personal",
				topic: item.topic,
				statement: item.statement,
				...(item.conflictKey !== undefined ? { conflictKey: item.conflictKey, polarity: item.polarity } : {}),
				verified: !item.inferred,
				outcome: "accepted",
			});
			if (observed.evidenceCreated) {
				result.imported++;
				if (observed.candidate?.status === "promoted") result.promoted++;
			} else {
				result.duplicate++;
			}
		} catch (error) {
			if (error instanceof CorrectionInputError) {
				result.skippedInvalid++;
				continue;
			}
			// Store corruption, lock/durability failures, and other runtime faults are
			// operational errors, not bad portability items. Never silently convert
			// them into a successful-looking partial import.
			throw error;
		}
	}
	return result;
}
