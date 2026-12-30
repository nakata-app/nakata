// Continual Harness — durable lesson store, locking, path safety, verification,
// rolling outcome scoring, and archival.
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import {
	createIndexedRecordCache,
	primeJsonRecordsIndexed,
	readJsonRecordsIndexed,
} from "./record-cache.ts";

export type LessonKind = "do" | "avoid";

export interface LessonApplicability {
	cwdDigest: string;
	triggerTokens: string[];
	requiredChecks: string[];
	toolSchemaDigest?: string;
	supportingEpisodeIds: string[];
}

export const LESSON_TRIAL_MIN_EVIDENCE = 2;

export function normalizeSupportingEpisodeIds(
	ids: readonly string[] | undefined,
	fallbackId?: string,
): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const source = ids && ids.length > 0 ? ids : fallbackId ? [fallbackId] : [];
	for (const raw of source) {
		if (typeof raw !== "string") continue;
		const clean = redactLessonText(raw).trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

export interface LessonProvenance {
	episodeId: string;
	outcome: EpisodeOutcome["outcome"];
	checks: string[];
	failedTools: string[];
	/** Proof-chain back-reference: repo commit/head the lesson came from. */
	repoCwd?: string;
	initialHead?: string | null;
	attestation?: string;
}

export interface AgentLessonRecord {
	name: string;
	kind: LessonKind;
	description: string;
	body: string;
	createdAt: string;
	lastUsedAt: string;
	useCount: number;
	successCount: number;
	failureCount: number;
	/** Rolling outcome window (GAP A), newest last, capped at ROLLING_WINDOW. */
	recentUses: Array<{ success: boolean; at: string }>;
	provenance: LessonProvenance;
	/** Semantic tags for cross-task matching (GAP C). */
	tags: string[];
	/** True only when description/body has a checkable claim and successCount >= 1. */
	verified: boolean;
	/** Number of system-prompt injections observed for this lesson (GAP F). */
	injectionCount: number;
	lastInjectedAt: string | null;
	/** Scope & multi-episode support for safe trial admission before verification. */
	applicability?: LessonApplicability;
}

export interface LessonPaths {
	root: string;
	records: string;
	archive: string;
	telemetry: string;
}

const SAFE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SECRET =
	/\b(sk-[A-Za-z0-9_-]{8,}|api[_-]?key\s*[:=]\s*\S+|token\s*[:=]\s*\S+|authorization\s*:\s*bearer\s+\S+)/gi;
const MAX_BODY = 20_000;

/** Rolling outcome window per lesson (GAP A). */
export const ROLLING_WINDOW = 10;
/** Min recent outcomes before the rolling trend can drive an archive. */
export const ROLLING_MIN_USES = 3;
/** Rolling window success ratio at or below which a lesson is harmful now. */
export const ROLLING_HARMFUL_RATIO = 0.5;

/** Default capacity cap on active lessons before utility-based eviction. */
export const DEFAULT_MAX_ACTIVE_LESSONS = 100;
/** Time-to-live for inactive verified lessons (90 days). */
export const VERIFIED_STALE_MS = 90 * 24 * 60 * 60 * 1000;
/** Time-to-live for unverified lessons with 0 successes (14 days). */
export const UNVERIFIED_STALE_MS = 14 * 24 * 60 * 60 * 1000;

export function lessonLearningPaths(home: string = runtimeHome()): LessonPaths {
	const root = join(resolveNakataStateDir(home), "learning", "lessons");
	return {
		root,
		records: join(root, "records"),
		archive: join(root, "archive"),
		telemetry: join(root, "telemetry.jsonl"),
	};
}

export function safeLessonName(name: string): string {
	const value = name.trim().toLowerCase();
	if (!SAFE_NAME.test(value)) throw new Error("invalid lesson name");
	return value;
}

export function redactLessonText(value: string): string {
	return redactSecrets(value).text.replace(SECRET, "[REDACTED]").slice(0, MAX_BODY);
}

export function lessonRecordPath(paths: LessonPaths, name: string): string {
	return join(paths.records, `${name}.json`);
}

/** Guard components including dangling links. */
export function assertLessonPathsSafe(paths: LessonPaths, name?: string): void {
	const stateRoot = dirname(dirname(paths.root));
	const components = [
		stateRoot,
		dirname(paths.root),
		paths.root,
		paths.records,
		paths.archive,
		paths.telemetry,
		join(paths.root, ".lessons.lock"),
		...(name ? [lessonRecordPath(paths, name)] : []),
	];
	for (const path of components) {
		try {
			if (lstatSync(path).isSymbolicLink()) {
				throw new Error(`lesson store refuses symlink: ${path}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

export function withLessonLock<T>(paths: LessonPaths, callback: () => T): T {
	assertLessonPathsSafe(paths);
	return withDirLock(join(paths.root, ".lessons.lock"), () => {
		assertLessonPathsSafe(paths);
		return callback();
	});
}

export function ensureLessonPaths(paths: LessonPaths): void {
	assertLessonPathsSafe(paths);
	mkdirSync(paths.records, { recursive: true, mode: 0o700 });
	mkdirSync(paths.archive, { recursive: true, mode: 0o700 });
	assertLessonPathsSafe(paths);
}

export function writeLessonRecord(paths: LessonPaths, record: AgentLessonRecord): void {
	assertLessonPathsSafe(paths, record.name);
	atomicWriteFile(lessonRecordPath(paths, record.name), `${JSON.stringify(record, null, 2)}\n`);
}

function appendTelemetry(paths: LessonPaths, entry: Record<string, unknown>): void {
	writeFileSync(paths.telemetry, `${JSON.stringify(entry)}\n`, {
		flag: "a",
		mode: 0o600,
	});
}

function parseRecord(text: string): AgentLessonRecord {
	const raw = JSON.parse(text) as Partial<AgentLessonRecord>;
	const rawApp = raw.applicability;
	const applicability: LessonApplicability | undefined =
		rawApp && typeof rawApp === "object"
			? {
					cwdDigest: typeof rawApp.cwdDigest === "string" ? rawApp.cwdDigest : "",
					triggerTokens: Array.isArray(rawApp.triggerTokens)
						? rawApp.triggerTokens.filter((t): t is string => typeof t === "string")
						: [],
					requiredChecks: Array.isArray(rawApp.requiredChecks)
						? rawApp.requiredChecks.filter((c): c is string => typeof c === "string")
						: [],
					...(typeof rawApp.toolSchemaDigest === "string" && rawApp.toolSchemaDigest
						? { toolSchemaDigest: rawApp.toolSchemaDigest }
						: {}),
					supportingEpisodeIds: normalizeSupportingEpisodeIds(
						rawApp.supportingEpisodeIds,
						raw.provenance?.episodeId,
					),
				}
			: undefined;
	return {
		...raw,
		recentUses: raw.recentUses ?? [],
		tags: raw.tags ?? [],
		provenance: raw.provenance ?? null,
		verified: raw.verified ?? false,
		injectionCount: raw.injectionCount ?? 0,
		lastInjectedAt: raw.lastInjectedAt ?? null,
		...(applicability ? { applicability } : {}),
	} as AgentLessonRecord;
}

function readRecord(path: string): AgentLessonRecord {
	return parseRecord(readFileSync(path, "utf8"));
}

const readOnlyLessonCache = createIndexedRecordCache<AgentLessonRecord>();

export function listAgentLessonsReadOnly(home: string = runtimeHome()): readonly AgentLessonRecord[] {
	const paths = lessonLearningPaths(home);
	assertLessonPathsSafe(paths);
	return readJsonRecordsIndexed({
		dir: paths.records,
		indexPath: join(paths.root, "records.index.json"),
		read: readRecord,
		cache: readOnlyLessonCache,
		rejectSymlinkEntries: true,
		symlinkErrorPrefix: "lesson store",
	});
}

export function primeAgentLessonsReadOnly(home: string = runtimeHome()): Promise<void> {
	const paths = lessonLearningPaths(home);
	assertLessonPathsSafe(paths);
	return primeJsonRecordsIndexed({
		dir: paths.records,
		indexPath: join(paths.root, "records.index.json"),
		read: readRecord,
		cache: readOnlyLessonCache,
		rejectSymlinkEntries: true,
		symlinkErrorPrefix: "lesson store",
	});
}

export function listAgentLessons(home: string = runtimeHome()): AgentLessonRecord[] {
	const paths = lessonLearningPaths(home);
	assertLessonPathsSafe(paths);
	if (!existsSync(paths.records)) return [];
	return readdirSync(paths.records)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => {
			try {
				assertLessonPathsSafe(paths, name.slice(0, -5));
				return [readRecord(join(paths.records, name))];
			} catch {
				return [];
			}
		});
}

/** Create a durable lesson record or record repeat confirmation if it already exists. */
export function createAgentLesson(options: {
	home?: string;
	name: string;
	kind: LessonKind;
	description: string;
	body: string;
	provenance: LessonProvenance;
	tags?: string[];
	applicability?: LessonApplicability;
}): { created: boolean; record: AgentLessonRecord; strengthened: boolean } {
	const home = options.home ?? runtimeHome();
	let targetName = safeLessonName(options.name);
	const paths = lessonLearningPaths(home);
	return withLessonLock(paths, () => {
		ensureLessonPaths(paths);
		let metadata = lessonRecordPath(paths, targetName);
		const now = new Date().toISOString();

		if (existsSync(metadata)) {
			const existing = readRecord(metadata);
			const existingCwd = existing.applicability?.cwdDigest;
			const incomingCwd = options.applicability?.cwdDigest;
			if (existingCwd && incomingCwd && existingCwd !== incomingCwd) {
				targetName = safeLessonName(`${targetName}-${incomingCwd.slice(0, 8)}`.slice(0, 64));
				assertLessonPathsSafe(paths, targetName);
				metadata = lessonRecordPath(paths, targetName);
			}
		}

		if (existsSync(metadata)) {
			const record = readRecord(metadata);
			const incomingIds = normalizeSupportingEpisodeIds(
				options.applicability?.supportingEpisodeIds,
				options.provenance?.episodeId,
			);
			const existingIds = normalizeSupportingEpisodeIds(
				record.applicability?.supportingEpisodeIds,
				record.provenance?.episodeId,
			);
			const addedIds = incomingIds.filter((id) => !existingIds.includes(id));

			if (incomingIds.length > 0 && addedIds.length === 0) {
				return { created: false, record, strengthened: false };
			}

			let updatedRecord = record;
			if (options.applicability || record.applicability || addedIds.length > 0) {
				const mergedIds = [...existingIds, ...addedIds];
				const mergedTriggers = [
					...new Set([
						...(record.applicability?.triggerTokens ?? []),
						...(options.applicability?.triggerTokens ?? []),
					]),
				];
				const mergedChecks = [
					...new Set([
						...(record.applicability?.requiredChecks ?? []),
						...(options.applicability?.requiredChecks ?? []),
					]),
				];
				const cwdDigest =
					record.applicability?.cwdDigest || options.applicability?.cwdDigest || "";
				const toolSchemaDigest =
					record.applicability?.toolSchemaDigest ?? options.applicability?.toolSchemaDigest;
				updatedRecord = {
					...record,
					tags: [...new Set([...record.tags, ...(options.tags ?? [])])],
					applicability: {
						cwdDigest,
						triggerTokens: mergedTriggers,
						requiredChecks: mergedChecks,
						...(toolSchemaDigest ? { toolSchemaDigest } : {}),
						supportingEpisodeIds: mergedIds,
					},
				};
				writeLessonRecord(paths, updatedRecord);
			}
			appendTelemetry(paths, { at: now, name: targetName, action: "strengthen" });
			return { created: false, record: updatedRecord, strengthened: true };
		}

		const normalizedApp = options.applicability
			? {
					...options.applicability,
					supportingEpisodeIds: normalizeSupportingEpisodeIds(
						options.applicability.supportingEpisodeIds,
						options.provenance?.episodeId,
					),
				}
			: undefined;

		const record: AgentLessonRecord = {
			name: targetName,
			kind: options.kind,
			description: redactLessonText(options.description).trim() || "Learned lesson",
			body: redactLessonText(options.body).trim(),
			createdAt: now,
			lastUsedAt: now,
			useCount: 0,
			successCount: 0,
			failureCount: 0,
			recentUses: [],
			provenance: options.provenance,
			tags: options.tags ?? [],
			verified: false,
			injectionCount: 0,
			lastInjectedAt: null,
			...(normalizedApp ? { applicability: normalizedApp } : {}),
		};
		writeLessonRecord(paths, record);
		appendTelemetry(paths, { at: now, name: targetName, action: "create", kind: record.kind });
		return { created: true, record, strengthened: false };
	});
}

/** Deterministic check whether a lesson contains a verifiable tool/command/path token. */
export function lessonHasCheckableClaim(description: string): boolean {
	if (!description) return false;
	if (/`[^`]+`/.test(description)) return true;
	if (/\b[a-z][a-z0-9]*_[a-z0-9_]+\b/i.test(description)) return true;
	if (
		/\b(?:[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z0-9]*[A-Z][A-Za-z0-9]*)\b/.test(
			description,
		)
	) {
		return true;
	}
	if (/\b[A-Za-z_$][A-Za-z0-9_$]*\s*\(\s*\)/.test(description)) return true;
	if (/(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+/i.test(description)) return true;
	if (/\b[a-z0-9_-]+\.(?:ts|tsx|js|mjs|cjs|json|py|rs|go|sh|md|yaml|yml|toml|sql)\b/i.test(description)) {
		return true;
	}
	if (
		/\b(?:bun|git|npm|pnpm|yarn|node|cargo|python3?|pytest|make|curl|tsc|biome|eslint|vitest|jest|bash|sh|zsh|rg|grep|sed|awk|docker|kubectl|sqlite3|gh|svelka|nakata)\b/i.test(
			description,
		)
	) {
		return true;
	}
	if (/\b(?:Read|Edit|Write|Bash|Grep|Glob|WebFetch|WebSearch|NotebookEdit|TodoWrite|ToolSearch)\b/.test(description)) {
		return true;
	}
	return false;
}

/** Single source of truth for the `verified` flag on a lesson record. */
export function verifyLesson(lesson: AgentLessonRecord): AgentLessonRecord {
	const checkable =
		lessonHasCheckableClaim(lesson.description) ||
		lessonHasCheckableClaim(lesson.body);
	const verified = checkable && lesson.successCount >= 1;
	return lesson.verified === verified ? lesson : { ...lesson, verified };
}

export function recordLessonUseUnlocked(
	paths: LessonPaths,
	name: string,
	success: boolean,
	executionId?: string,
): AgentLessonRecord {
	assertLessonPathsSafe(paths, name);
	const record = readRecord(lessonRecordPath(paths, name));
	const at = new Date().toISOString();
	const recentUses = [...record.recentUses, { success, at }].slice(-ROLLING_WINDOW);
	const verified = verifyLesson({
		...record,
		lastUsedAt: at,
		useCount: record.useCount + 1,
		successCount: record.successCount + (success ? 1 : 0),
		failureCount: record.failureCount + (success ? 0 : 1),
		recentUses,
	});
	writeLessonRecord(paths, verified);
	appendTelemetry(paths, { at, name, action: "outcome", success, executionId });
	return verified;
}

export function recordLessonUse(options: {
	home?: string;
	name: string;
	success: boolean;
	executionId?: string;
}): AgentLessonRecord {
	const paths = lessonLearningPaths(options.home);
	const name = safeLessonName(options.name);
	return withLessonLock(paths, () =>
		recordLessonUseUnlocked(paths, name, options.success, options.executionId),
	);
}

/** Record prompt-injection evidence for a lesson without modifying outcome scores. */
export function recordLessonInjection(options: {
	home?: string;
	name: string;
	executionId?: string;
}): AgentLessonRecord {
	const paths = lessonLearningPaths(options.home);
	const name = safeLessonName(options.name);
	return withLessonLock(paths, () => {
		assertLessonPathsSafe(paths, name);
		const record = readRecord(lessonRecordPath(paths, name));
		const at = new Date().toISOString();
		const next: AgentLessonRecord = {
			...record,
			injectionCount: record.injectionCount + 1,
			lastInjectedAt: at,
		};
		writeLessonRecord(paths, next);
		appendTelemetry(paths, { at, name, action: "inject", executionId: options.executionId });
		return next;
	});
}

const lastInjectedByHome = new Map<string, { at: number; names: string[] }>();

export function setLastInjectedLessons(home: string | undefined, names: string[]): void {
	try {
		lastInjectedByHome.set(home ?? runtimeHome(), { at: Date.now(), names: [...names] });
	} catch {
		// Memory mirror must never break prompt construction.
	}
}

export function getLastInjectedLessons(home?: string): string[] | undefined {
	try {
		return lastInjectedByHome.get(home ?? runtimeHome())?.names;
	} catch {
		return undefined;
	}
}

/** Success ratio over the last ROLLING_WINDOW scored uses, or null if < ROLLING_MIN_USES. */
export function lessonRollingRatio(lesson: AgentLessonRecord): number | null {
	const recent = lesson.recentUses;
	if (recent.length < ROLLING_MIN_USES) return null;
	const successes = recent.filter((u) => u.success).length;
	return successes / recent.length;
}

/** Archive a lesson into `archive/` (never hard-delete). */
export function archiveAgentLessonUnlocked(
	paths: LessonPaths,
	name: string,
	minSuccessRatio: number,
	skipRatioCheck?: boolean,
): { archived: boolean; reason: string } {
	assertLessonPathsSafe(paths, name);
	const metadata = lessonRecordPath(paths, name);
	if (!existsSync(metadata)) return { archived: false, reason: "not-found" };
	const record = readRecord(metadata);
	const uses = record.useCount;
	if (!skipRatioCheck) {
		if (uses === 0) return { archived: false, reason: "unused" };
		if (record.successCount / uses >= minSuccessRatio) {
			return { archived: false, reason: "healthy" };
		}
	}
	ensureLessonPaths(paths);
	const stamp = `${Date.now()}-${process.pid}`;
	const archivePath = join(paths.archive, `${name}-${stamp}`);
	assertLessonPathsSafe(paths, name);
	renameSync(metadata, archivePath);
	const ratioText =
		uses === 0 ? "unused (0 uses)" : `success-ratio ${(record.successCount / uses).toFixed(2)}`;
	return { archived: true, reason: `${ratioText} below ${minSuccessRatio}` };
}

export function archiveAgentLesson(options: {
	home?: string;
	name: string;
	minSuccessRatio: number;
	skipRatioCheck?: boolean;
}): { archived: boolean; reason: string } {
	const paths = lessonLearningPaths(options.home);
	const name = safeLessonName(options.name);
	return withLessonLock(paths, () =>
		archiveAgentLessonUnlocked(paths, name, options.minSuccessRatio, options.skipRatioCheck),
	);
}
