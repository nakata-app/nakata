// Session harvest: replay the user messages of past sessions through the
// correction engine so lasting preferences ("build your coding taste") are
// learned from history instead of only from the live session.
//
// This is a thin ORCHESTRATION layer over existing, tested pieces:
//   - listSessions() / readSession()  -> enumerate + load prior conversations
//   - observeCorrectionPrompt()        -> extract a preference from one message
//     and feed it to the event-sourced CorrectionCompiler (same path the live
//     TUI uses). A preference seen in two distinct sessions is auto-promoted to
//     an active rule, so harvesting real history is exactly what surfaces
//     durable taste. No new learning logic lives here.
//
// Kept pure and dependency-injected (deps param) so it is unit-testable without
// touching the real session store or ~/.svelka on disk.

import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { listSessions, readSession } from "../session/store.ts";
import { observeCorrectionPrompt } from "./observer.ts";
import { assertPrivateMetadataPath } from "./private-metadata-path.ts";
import { correctionStoreDir } from "./store.ts";
import type { CorrectionState, CorrectionStoreOptions } from "./types.ts";

/** Sessions needed before the welcome dialog offers to learn taste. Below this
 *  the payoff is too small to justify interrupting the empty screen. */
export const HARVEST_OFFER_THRESHOLD = 5;

/** Default cap for a manual/startup history harvest. A user may explicitly pass
 *  limit: 0 to request an uncapped scan, but ordinary /taste learn must not walk
 *  an arbitrarily large lifetime session archive synchronously. */
export const HARVEST_SESSION_LIMIT = 100;

/** Maximum persisted messages read from any one historical session. The JSONL
 * store uses this maxTail to switch to its bounded reverse reader, preventing a
 * single enormous transcript from being materialized during taste harvest. */
export const HARVEST_MESSAGE_LIMIT = 500;

// Marker values are one integer or one ISO timestamp; anything larger is corrupt.
const MAX_HARVEST_MARKER_BYTES = 4 * 1024;
// The deterministic observer accepts at most a 240-character normalized
// preference. Skip absurd raw records before trim/regex work rather than letting a
// multi-megabyte persisted user message turn manual/startup harvest into a CPU spike.
const MAX_HARVEST_OBSERVER_INPUT_CHARS = 4 * 1024;

export type TasteHistoryDecision = "accepted" | "declined";

type MarkerKind = "offered" | "scanned" | "decision";
interface MarkerTarget { home: string; dir: string; path: string }

function markerKey(projectKey: string): string {
	return createHash("sha256").update(projectKey).digest("hex").slice(0, 24);
}

function markerFile(projectKey: string, kind: MarkerKind, home?: string): MarkerTarget {
	const activeHome = home ?? runtimeHome();
	const dir = correctionStoreDir(activeHome);
	return { home: activeHome, dir, path: join(dir, `.taste-${kind}-${markerKey(projectKey)}`) };
}

function readMarkerTextBounded(path: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > MAX_HARVEST_MARKER_BYTES) return undefined;
		const size = Math.max(0, Math.floor(before.size));
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const count = readSync(fd, buffer, offset, size - offset, null);
			if (count === 0) break;
			offset += count;
		}
		const after = fstatSync(fd);
		if (offset !== size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino) return undefined;
		return buffer.toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
	}
}

function markerReadable(projectKey: string, kind: MarkerKind, home?: string): string | undefined {
	const target = markerFile(projectKey, kind, home);
	try {
		assertPrivateMetadataPath(target.home, target.path);
		if (!existsSync(target.path)) return undefined;
		const raw = readMarkerTextBounded(target.path);
		return raw?.trim();
	} catch {
		return undefined;
	}
}

function writeMarker(projectKey: string, kind: MarkerKind, value: string, home?: string): void {
	const target = markerFile(projectKey, kind, home);
	assertPrivateMetadataPath(target.home, target.path);
	if (!existsSync(target.dir)) mkdirSync(target.dir, { recursive: true, mode: 0o700 });
	assertPrivateMetadataPath(target.home, target.path);
	chmodSync(target.dir, 0o700);
	writeFileSync(target.path, value, { mode: 0o600 });
	chmodSync(target.path, 0o600);
}

/** True once the harvest dialog was offered for this project (marker exists). */
export function harvestOffered(projectKey: string, home?: string): boolean {
	return markerReadable(projectKey, "offered", home) !== undefined;
}

/** Record that the harvest dialog was offered, so it is not shown again. */
export function markHarvestOffered(projectKey: string, home?: string): void {
	try {
		writeMarker(projectKey, "offered", new Date().toISOString(), home);
	} catch {
		// Best-effort: a failed marker only means the dialog may be offered again.
	}
}

/** Persist the user's one-time learn-from-history choice. */
export function recordTasteHistoryDecision(
	projectKey: string,
	decision: TasteHistoryDecision,
	home?: string,
): void {
	try {
		writeMarker(projectKey, "decision", decision, home);
	} catch {
		/* best-effort: startup remains usable even on a read-only home */
	}
}

/**
 * Return the durable one-time onboarding decision. Legacy installs only had an
 * `offered` marker and cannot distinguish Yes from Not now; migrate those to
 * accepted so an already-seen prompt never comes back and future learning can
 * continue silently.
 */
export function tasteHistoryDecision(
	projectKey: string,
	home?: string,
): TasteHistoryDecision | undefined {
	const raw = markerReadable(projectKey, "decision", home);
	if (raw === "accepted" || raw === "declined") return raw;
	if (harvestOffered(projectKey, home)) return "accepted";
	return undefined;
}

/** How many sessions were scanned at the last harvest for this project (0 if
 *  never). */
export function lastScannedSessionCount(projectKey: string, home?: string): number {
	const raw = markerReadable(projectKey, "scanned", home);
	if (raw === undefined || !/^(?:0|[1-9]\d*)$/u.test(raw)) return 0;
	const n = Number(raw);
	return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** Record the session count scanned now, so future starts compare against it. */
export function recordScannedSessionCount(projectKey: string, count: number, home?: string): void {
	try {
		const safeCount = Number.isSafeInteger(count) && count >= 0 ? count : 0;
		writeMarker(projectKey, "scanned", String(safeCount), home);
	} catch {
		/* best-effort */
	}
}

/**
 * One-time startup onboarding decision. Once a durable decision exists, the
 * taste axis never appears again for that project. This intentionally avoids
 * recurring launch-time prompts.
 */
export function shouldShowTasteAxis(input: {
	projectKey: string;
	sessionCount: number;
	home?: string;
}): boolean {
	if (input.sessionCount < HARVEST_OFFER_THRESHOLD) return false;
	return tasteHistoryDecision(input.projectKey, input.home) === undefined;
}

/**
 * After the one-time Yes choice, silently harvest only when new sessions have
 * accumulated since the previous scan. An explicit decline disables this.
 */
export function shouldAutoHarvestTaste(input: {
	projectKey: string;
	sessionCount: number;
	home?: string;
}): boolean {
	if (tasteHistoryDecision(input.projectKey, input.home) !== "accepted") return false;
	return input.sessionCount > lastScannedSessionCount(input.projectKey, input.home);
}

/**
 * Pure decision: should the welcome screen offer to learn taste from history?
 * Yes only when it has not been offered before for this project, no personal
 * preference has been learned yet, and there are enough sessions to be worth it.
 */
export function shouldOfferHarvest(input: {
	alreadyOffered: boolean;
	state: Pick<CorrectionState, "candidates">;
	sessionCount: number;
}): boolean {
	if (input.alreadyOffered) return false;
	if (input.sessionCount < HARVEST_OFFER_THRESHOLD) return false;
	const hasPersonal = input.state.candidates.some((c) => c.scope === "personal");
	return !hasPersonal;
}

export interface HarvestSummary {
	/** Sessions enumerated. */
	sessions: number;
	/** User messages fed through the extractor. */
	messages: number;
	/** Messages that yielded a preference notice (evidence recorded). */
	evidence: number;
	/** Notices whose candidate flipped to an active (promoted) rule. */
	promoted: number;
}

export interface HarvestOptions extends CorrectionStoreOptions {
	/** Project directory whose sessions are harvested. */
	cwd: string;
	/** Cap on sessions scanned (newest first). Undefined = 100; 0 = uncapped. */
	limit?: number;
}

/** Injectable seams so tests avoid the real store; defaults hit production. */
export interface HarvestDeps {
	listSessions: typeof listSessions;
	readSession: typeof readSession;
	observeCorrectionPrompt: typeof observeCorrectionPrompt;
}

const defaultDeps: HarvestDeps = { listSessions, readSession, observeCorrectionPrompt };

function harvestLimit(value: number | undefined): number | undefined {
	if (value === 0) return undefined;
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.max(1, Math.floor(value));
	return HARVEST_SESSION_LIMIT;
}

/**
 * Replay past sessions' user messages through the correction engine.
 * Returns a summary; the durable side effect is candidates/rules written to the
 * correction store by observeCorrectionPrompt. Safe to run repeatedly: the
 * engine dedupes evidence per (session, preference), so a second harvest of the
 * same history does not double-count.
 */
export function harvestSessions(
	options: HarvestOptions,
	deps: HarvestDeps = defaultDeps,
): HarvestSummary {
	const summary: HarvestSummary = { sessions: 0, messages: 0, evidence: 0, promoted: 0 };
	const list = deps.listSessions(options.cwd, options.home, {
		limit: harvestLimit(options.limit),
		order: "sequence",
		includeArchived: true,
		includeFirstUserLine: false,
	});
	for (const entry of list) {
		summary.sessions += 1;
		let messages: ReturnType<typeof deps.readSession>;
		try {
			messages = deps.readSession(entry.id, options.cwd, options.home, HARVEST_MESSAGE_LIMIT);
		} catch {
			continue; // a single unreadable session must not abort the harvest
		}
		for (const message of messages) {
			if (message.type !== "user") continue;
			const text = typeof message.content === "string" ? message.content : "";
			if (!text || text.length > MAX_HARVEST_OBSERVER_INPUT_CHARS || !text.trim()) continue;
			summary.messages += 1;
			const notice = deps.observeCorrectionPrompt({
				home: options.home,
				text,
				cwd: options.cwd,
				sessionId: entry.id,
			});
			if (!notice) continue;
			summary.evidence += 1;
			if (notice.kind === "learned") summary.promoted += 1;
		}
	}
	return summary;
}