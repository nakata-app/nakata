// workstate.ts, Svelka agent work-state persistence.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalSessionCwd, encodeCwd, isValidSessionId } from "../session/jsonl-store.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";

export interface WorkStateItemGroup {
	completed: string[];
	active: string[];
	blocked: string[];
}

export interface WorkState {
	objective: string;
	importantDetails: string[];
	workState: WorkStateItemGroup;
	nextMove: string;
	relevantFiles: string[];
	updatedAt: string;
	revision?: number;
	sessionId?: string;
	lastReliableAction?: string;
	createdAt?: string;
}

const EMPTY_GROUP: WorkStateItemGroup = { completed: [], active: [], blocked: [] };
const MAX_WORK_STATE_BYTES = 1024 * 1024;
const MAX_WORK_STATE_ITEMS = 1024;
const MAX_WORK_STATE_STRING_CHARS = 64 * 1024;

export function emptyWorkState(): WorkState {
	return {
		objective: "",
		importantDetails: [],
		workState: { ...EMPTY_GROUP },
		nextMove: "",
		relevantFiles: [],
		updatedAt: new Date(0).toISOString(),
		revision: 0,
	};
}

function workStateRoot(): string {
	// The exact sibling .svelka -> .nakata alias is supported; other links
	// remain at .svelka so the lstat guard below rejects them.
	return resolveNakataStateDir(runtimeHome());
}

function workStateDir(cwd: string): string {
	// Match the session transcript's canonical project directory, including
	// /var vs /private/var aliases on macOS.
	return join(workStateRoot(), "projects", encodeCwd(canonicalSessionCwd(cwd)));
}

/** Absolute path of a cwd's project-scoped workstate file. */
export function workStatePath(cwd: string): string {
	return join(workStateDir(cwd), "workstate.json");
}

function assertWorkStatePathSafe(cwd: string, targetPath?: string): void {
	const root = workStateRoot();
	const dir = workStateDir(cwd);
	const check = (path: string, message: string): void => {
		try {
			if (lstatSync(path).isSymbolicLink()) throw new Error(message);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	};
	for (const path of [root, join(root, "projects"), dir]) {
		check(path, "workstate refuses symlinked project directory");
	}
	for (const path of [join(dir, "workstate.json"), ...(targetPath ? [targetPath] : [])]) {
		check(path, "workstate refuses symlinked state file");
	}
}

/** Open without following links, and reject oversized or invalid persisted JSON. */
function readPersistedWorkState(path: string): Partial<WorkState> {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > MAX_WORK_STATE_BYTES) {
			throw new Error("invalid workstate file type or size");
		}
		const raw = readFileSync(fd, "utf8");
		if (Buffer.byteLength(raw, "utf8") > MAX_WORK_STATE_BYTES) {
			throw new Error("invalid workstate file size");
		}
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("invalid workstate JSON object");
		}
		return parsed as Partial<WorkState>;
	} finally {
		closeSync(fd);
	}
}

/** Read the persisted workstate for a cwd. Missing/corrupt/unsafe file → empty state. */
export function loadWorkState(cwd: string): WorkState {
	try {
		assertWorkStatePathSafe(cwd);
		const parsed = readPersistedWorkState(workStatePath(cwd));
		return normalizeWorkState(parsed, boundedString(parsed.updatedAt));
	} catch {
		return emptyWorkState();
	}
}

function nonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeWorkState(raw: Partial<WorkState>, updatedAt: string): WorkState {
	return {
		objective: boundedString(raw.objective),
		importantDetails: asStringList(raw.importantDetails),
		workState: {
			completed: asStringList(raw.workState?.completed),
			active: asStringList(raw.workState?.active),
			blocked: asStringList(raw.workState?.blocked),
		},
		nextMove: boundedString(raw.nextMove),
		relevantFiles: asStringList(raw.relevantFiles),
		updatedAt,
		revision: nonNegativeInt(raw.revision) ?? 0,
		...(typeof raw.sessionId === "string" ? { sessionId: boundedString(raw.sessionId) } : {}),
		...(typeof raw.lastReliableAction === "string" ? { lastReliableAction: boundedString(raw.lastReliableAction) } : {}),
		...(typeof raw.createdAt === "string" ? { createdAt: boundedString(raw.createdAt) } : {}),
	};
}

function boundedString(value: unknown): string {
	return typeof value === "string" ? value.slice(0, MAX_WORK_STATE_STRING_CHARS) : "";
}

function asStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((v): v is string => typeof v === "string")
		.slice(0, MAX_WORK_STATE_ITEMS)
		.map((v) => v.slice(0, MAX_WORK_STATE_STRING_CHARS));
}

/** Persist a bounded workstate atomically without following a state/project symlink. */
export function saveWorkState(cwd: string, raw: Partial<WorkState>, owner?: string): WorkState {
	assertWorkStatePathSafe(cwd);
	const dir = workStateDir(cwd);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return withDirLock(join(dir, ".workstate.lock"), () => {
		assertWorkStatePathSafe(cwd);
		let previous: WorkState;
		try {
			const parsed = readPersistedWorkState(workStatePath(cwd));
			previous = normalizeWorkState(parsed, boundedString(parsed.updatedAt));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				previous = emptyWorkState();
			} else {
				throw new Error("workstate refuses invalid persisted state", { cause: error });
			}
		}
		const currentRevision = previous.revision ?? 0;
		const expectedRevision = nonNegativeInt(raw.revision);
		if (expectedRevision === undefined && currentRevision > 0) {
			throw new Error(`workstate revision required: current ${currentRevision}`);
		}
		if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
			throw new Error(`stale workstate revision: expected ${expectedRevision}, current ${currentRevision}`);
		}
		const now = new Date().toISOString();
		const snapshotId = owner ?? activeSessionResolver?.();
		if (snapshotId && !isValidSessionId(snapshotId)) throw new Error("invalid workstate session");
		const sameOwner = !snapshotId || previous.sessionId === snapshotId;
		const state: WorkState = {
			objective: boundedString(raw.objective),
			importantDetails: asStringList(raw.importantDetails),
			workState: {
				completed: asStringList(raw.workState?.completed),
				active: asStringList(raw.workState?.active),
				blocked: asStringList(raw.workState?.blocked),
			},
			nextMove: boundedString(raw.nextMove),
			relevantFiles: asStringList(raw.relevantFiles),
			updatedAt: now,
			revision: currentRevision + 1,
			...(snapshotId ? { sessionId: snapshotId } : typeof raw.sessionId === "string" ? { sessionId: boundedString(raw.sessionId) } : previous.sessionId ? { sessionId: previous.sessionId } : {}),
			...(typeof raw.lastReliableAction === "string" ? { lastReliableAction: boundedString(raw.lastReliableAction) } : sameOwner && previous.lastReliableAction ? { lastReliableAction: previous.lastReliableAction } : {}),
			createdAt: (sameOwner && previous.createdAt) || raw.createdAt || now,
		};
		assertWorkStatePathSafe(cwd);
		const serialized = JSON.stringify(state, null, 2);
		if (Buffer.byteLength(serialized, "utf8") > MAX_WORK_STATE_BYTES) {
			throw new Error("workstate exceeds persistence size limit");
		}
		atomicWriteFile(workStatePath(cwd), serialized);
		try {
			if (snapshotId) saveSessionWorkStateUnlocked(cwd, snapshotId, state);
		} catch {
			/* best-effort; the project state above is already persisted */
		}
		return state;
	});
}

/** The session that owns this process. Set once by the TUI; read on every write. */
let activeSessionResolver: (() => string | undefined) | undefined;

export function setWorkStateSessionSource(
	resolver: (() => string | undefined) | undefined,
): void {
	activeSessionResolver = resolver;
}

/**
 * Absolute path of the per-session work-state snapshot. The project file keeps
 * only the newest state, so a snapshot is what makes the resume picker able to
 * show the objective/next move a SPECIFIC session was working on.
 */
function sessionWorkStatePath(cwd: string, sessionId: string): string {
	return join(workStateDir(cwd), `${sessionId}.workstate.json`);
}

/** Read a session's work-state snapshot. Missing/corrupt/unsafe file → empty state. */
export function loadSessionWorkState(cwd: string, sessionId: string): WorkState {
	if (!isValidSessionId(sessionId)) return emptyWorkState();
	try {
		const path = sessionWorkStatePath(cwd, sessionId);
		assertWorkStatePathSafe(cwd, path);
		const parsed = readPersistedWorkState(path);
		return normalizeWorkState(parsed, boundedString(parsed.updatedAt));
	} catch {
		return emptyWorkState();
	}
}

/** A project revision guards the write, but only this session owns its content. */
export function loadTaskState(cwd: string, sessionId?: string): WorkState {
	const project = loadWorkState(cwd);
	if (!sessionId) return project;
	if (!isValidSessionId(sessionId)) return emptyWorkState();
	if (project.sessionId === sessionId) return project;
	const saved = loadSessionWorkState(cwd, sessionId);
	const state = saved.sessionId && saved.sessionId !== sessionId ? emptyWorkState() : saved;
	return { ...state, sessionId, revision: project.revision };
}

/** Called only with the project lock held; does not try to reacquire it. */
function saveSessionWorkStateUnlocked(
	cwd: string,
	sessionId: string,
	raw: Partial<WorkState>,
): void {
	if (!isValidSessionId(sessionId)) return;
	const path = sessionWorkStatePath(cwd, sessionId);
	assertWorkStatePathSafe(cwd, path);
	const state = normalizeWorkState(raw, new Date().toISOString());
	const serialized = JSON.stringify(state, null, 2);
	if (Buffer.byteLength(serialized, "utf8") > MAX_WORK_STATE_BYTES) return;
	atomicWriteFile(path, serialized);
}

/** Persist a session snapshot under the shared project lock. Unsafe links are rejected. */
export function saveSessionWorkState(
	cwd: string,
	sessionId: string,
	raw: Partial<WorkState>,
): void {
	if (!isValidSessionId(sessionId)) return;
	const path = sessionWorkStatePath(cwd, sessionId);
	assertWorkStatePathSafe(cwd, path);
	const dir = workStateDir(cwd);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		withDirLock(join(dir, ".workstate.lock"), () => {
			assertWorkStatePathSafe(cwd, path);
			saveSessionWorkStateUnlocked(cwd, sessionId, raw);
		});
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("workstate refuses symlinked")) {
			throw error;
		}
		/* Other snapshot I/O failures are best-effort, not turn-fatal. */
	}
}

const WORK_STATE_OPEN_TAG = "<work_state_json>";
const WORK_STATE_CLOSE_TAG = "</work_state_json>";

export function reliableActionFromTerminalEvidence(input: {
	outcome: "VERIFIED" | "FAILED" | "BLOCKED" | "INCONCLUSIVE" | undefined;
	stopReason?: string;
	evidence?: {
		toolCallCount?: number;
		mutations?: Array<unknown>;
		tests?: Array<{ status?: string }>;
	};
}): string | null {
	if ((input.outcome !== "VERIFIED" && input.outcome !== "FAILED") || !input.evidence) return null;
	const passed = input.evidence.tests?.filter((test) => test.status === "passed").length ?? 0;
	const failed = input.evidence.tests?.filter((test) => test.status === "failed").length ?? 0;
	const parts = [
		input.outcome,
		input.stopReason ? "stop=" + boundedString(input.stopReason) : undefined,
		typeof input.evidence.toolCallCount === "number" ? "tools=" + input.evidence.toolCallCount : undefined,
		input.evidence.mutations ? "mutations=" + input.evidence.mutations.length : undefined,
		input.evidence.tests ? "checks=" + passed + " passed/" + failed + " failed" : undefined,
	].filter((part): part is string => Boolean(part));
	return parts.join("; ");
}

export function isWorkStateEmpty(state: WorkState): boolean {
	return (
		!state.objective &&
		state.importantDetails.length === 0 &&
		state.workState.completed.length === 0 &&
		state.workState.active.length === 0 &&
		state.workState.blocked.length === 0 &&
		!state.nextMove &&
		state.relevantFiles.length === 0
	);
}

export function workStatePromptBlock(state: WorkState): string {
	const current = isWorkStateEmpty(state)
		? "No work state recorded yet."
		: JSON.stringify(
				{
					objective: state.objective,
					importantDetails: state.importantDetails,
					workState: state.workState,
					nextMove: state.nextMove,
					relevantFiles: state.relevantFiles,
				},
				null,
				2,
			);
	return [
		"PERSISTED WORK STATE (project-scoped; survives session restarts and earlier compactions).",
		"It is a starting point, NOT ground truth: the conversation is authoritative. Correct any field the conversation contradicts, keep everything still valid, and drop finished or obsolete items.",
		current,
		`Preserve current user decisions and prohibitions in importantDetails. Replace superseded decisions with the latest user correction. Record failed attempts and their causes in blocked, verified progress in completed, unfinished work in active and the immediate next step in nextMove. Never infer permission from a plan. After the summary, emit the refreshed work state as a single JSON object between ${WORK_STATE_OPEN_TAG} and ${WORK_STATE_CLOSE_TAG} tags, with no prose or code fences inside the block. Keys: objective (string), importantDetails (string[]), workState {completed (string[]), active (string[]), blocked (string[])}, nextMove (string), relevantFiles (string[]). Include every key; use "" or [] when empty.`,
	].join("\n\n");
}

/** Stable comparison key while preserving the first human-readable spelling. */
function workItemKey(value: string): string {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function distinctWorkItems(items: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const item of items) {
		const trimmed = item.trim();
		const key = workItemKey(trimmed);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		result.push(trimmed);
	}
	return result;
}

/** Retain durable workspace paths, not discarded macOS/sandbox scratch files. */
function cleanRelevantFiles(items: string[]): string[] {
	const normalized = items.map((item) =>
		item.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^(?:\.\/)+/, ""),
	).filter((item) =>
		item.length > 0 &&
		!/^\/(?:tmp|private\/tmp|var\/tmp|private\/var\/tmp|var\/folders|private\/var\/folders)(?:\/|$)/i.test(item),
	);
	return distinctWorkItems(normalized);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Find a balanced object even inside prose or fenced blocks; respect quoted braces. */
function parseWorkStateObject(block: string): Record<string, unknown> | null {
	if (Buffer.byteLength(block, "utf8") > MAX_WORK_STATE_BYTES) return null;
	try {
		const direct: unknown = JSON.parse(block.trim());
		if (isJsonObject(direct)) return direct;
	} catch {
		// A prose/fenced wrapper may precede or follow the object.
	}
	for (let start = 0; start < block.length; start++) {
		if (block[start] !== "{") continue;
		let depth = 0;
		let quoted = false;
		let escaped = false;
		for (let end = start; end < block.length; end++) {
			const char = block[end];
			if (quoted) {
				if (escaped) escaped = false;
				else if (char === "\\") escaped = true;
				else if (char === '"') quoted = false;
				continue;
			}
			if (char === '"') quoted = true;
			else if (char === "{") depth++;
			else if (char === "}" && --depth === 0) {
				try {
					const value: unknown = JSON.parse(block.slice(start, end + 1));
					if (isJsonObject(value)) return value;
				} catch {
					// The next balanced candidate may still be valid.
				}
				break;
			}
		}
	}
	return null;
}

export function extractWorkStateUpdate(raw: string, current: WorkState): WorkState | null {
	const blocks = [...raw.matchAll(/<work_state_json>([\s\S]*?)<\/work_state_json>/g)];
	if (blocks.length === 0) return null;
	const analysisRanges = [...raw.matchAll(/<analysis>[\s\S]*?<\/analysis>/g)]
		.map((match) => [match.index, match.index + match[0].length] as const);
	const inAnalysis = (index: number): boolean =>
		analysisRanges.some(([begin, end]) => index >= begin && index < end);
	// Prefer a final real block over example markers inside <analysis>.
	const candidates = [...blocks].reverse().sort((a, b) =>
		Number(inAnalysis(a.index)) - Number(inAnalysis(b.index))
	);
	for (const match of candidates) {
		const p = parseWorkStateObject(match[1] ?? "");
		if (!p) continue;
		const group = isJsonObject(p.workState) ? p.workState : {};
		const list = (value: unknown, fallback: string[]): string[] =>
			distinctWorkItems(Array.isArray(value) ? asStringList(value) : asStringList(fallback));
		const completed = list(group.completed, current.workState.completed);
		const done = new Set(completed.map(workItemKey));
		const active = list(group.active, current.workState.active)
			.filter((item) => !done.has(workItemKey(item)));
		const activeKeys = new Set(active.map(workItemKey));
		const explicitlyUpdatedActive = Array.isArray(group.active);
		const blocked = list(group.blocked, current.workState.blocked)
			.filter((item) => !done.has(workItemKey(item)) &&
				(!explicitlyUpdatedActive || !activeKeys.has(workItemKey(item))));
		return {
			objective: typeof p.objective === "string" ? boundedString(p.objective) : current.objective,
			importantDetails: list(p.importantDetails, current.importantDetails),
			workState: { completed, active, blocked },
			nextMove: typeof p.nextMove === "string" ? boundedString(p.nextMove) : current.nextMove,
			relevantFiles: cleanRelevantFiles(Array.isArray(p.relevantFiles)
				? asStringList(p.relevantFiles) : asStringList(current.relevantFiles)),
			updatedAt: current.updatedAt,
			revision: current.revision,
			...(current.sessionId ? { sessionId: current.sessionId } : {}),
			...(current.lastReliableAction ? { lastReliableAction: current.lastReliableAction } : {}),
			...(current.createdAt ? { createdAt: current.createdAt } : {}),
		};
	}
	return null;
}

export function stripWorkStateBlock(text: string): string {
	return text
		.replace(/<work_state_json>[\s\S]*?<\/work_state_json>/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function renderWorkStateCompact(state: WorkState): string {
	const lines: string[] = [];
	const field = (label: string, text: string, cap = 360) => {
		const value = text.replace(/\s+/g, " ").trim();
		if (value) lines.push(label + ": " + (value.length > cap ? value.slice(0, cap - 1) + "…" : value));
	};
	field("Objective", state.objective);
	field("Decisions and constraints", state.importantDetails.join("; "), 900);
	field("Completed", state.workState.completed.slice(-5).join("; "));
	field("Active", state.workState.active.join("; "));
	field("Blocked", state.workState.blocked.join("; "));
	field("Last verified action", state.lastReliableAction ?? "");
	field("Next move", state.nextMove);
	field("Relevant files", state.relevantFiles.join(", "));
	return lines.join("\n");
}

export function renderWorkState(state: WorkState): string {
	const lines: string[] = [];
	if (state.objective) lines.push(`Objective:         ${state.objective}`);
	for (const detail of state.importantDetails) lines.push(`Detail:            ${detail}`);
	const active = state.workState.active.join("; ");
	if (active) lines.push(`Active:            ${active}`);
	const completed = state.workState.completed.join("; ");
	if (completed) lines.push(`Completed:         ${completed}`);
	const blocked = state.workState.blocked.join("; ");
	if (blocked) lines.push(`Blocked:           ${blocked}`);
	if (state.nextMove) lines.push(`Next move:         ${state.nextMove}`);
	for (const file of state.relevantFiles) lines.push(`Relevant file:     ${file}`);
	if (state.updatedAt && new Date(state.updatedAt).getTime() > 0) {
		lines.push(`Last updated:      ${new Date(state.updatedAt).toISOString()}`);
	}
	return lines.length === 0 ? "(no work state recorded yet)" : lines.join("\n");
}
