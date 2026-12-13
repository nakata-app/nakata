// Non-blocking, bounded transcript search indexer for SessionPicker and SessionPanel.
import { userRequestText } from "../agent/user-request.ts";
import { extractMessageText } from "../session/closed-digest.ts";
import { readSessionAsync } from "../session/store.ts";
import type { PersistedMessage } from "../session/types.ts";
import { normalizeSessionSearchText } from "./session-panel-model.ts";
import type { SearchableSessionEntry } from "./view-state.ts";

const MAX_SESSION_INDEX_CHARS = 400_000;
const HEAD_BUDGET_CHARS = 100_000;
const TAIL_BUDGET_CHARS = 300_000;
const MAX_CACHED_SESSIONS = 400;
const DEFAULT_BATCH_SIZE = 4;

interface CachedSessionIndex {
	mtimeMs: number;
	entries: SearchableSessionEntry[];
}

const sessionSearchCache = new Map<string, CachedSessionIndex>();

function cacheKey(cwd: string, id: string): string {
	return `${cwd}\0${id}`;
}

function setCachedIndex(cwd: string, id: string, mtimeMs: number, entries: SearchableSessionEntry[]): void {
	const key = cacheKey(cwd, id);
	if (sessionSearchCache.has(key)) sessionSearchCache.delete(key);
	sessionSearchCache.set(key, { mtimeMs, entries });
	while (sessionSearchCache.size > MAX_CACHED_SESSIONS) {
		const oldest = sessionSearchCache.keys().next().value;
		if (oldest === undefined) break;
		sessionSearchCache.delete(oldest);
	}
}

export function clearSessionSearchIndexCache(): void {
	sessionSearchCache.clear();
}

/**
 * Extract normalized, boilerplate-stripped user & assistant chat entries for search.
 * Skips tool_result/system dumps so tool output noise never crowds out real chat words.
 */
export function extractSessionSearchEntries(
	messages: readonly PersistedMessage[],
): SearchableSessionEntry[] {
	const all: SearchableSessionEntry[] = [];
	let totalChars = 0;
	for (const m of messages) {
		if (m.type !== "user" && m.type !== "assistant") continue;
		const raw = extractMessageText((m as { content?: unknown }).content);
		const cleaned = m.type === "user" ? userRequestText(raw) : raw;
		const display = cleaned.replace(/\s+/g, " ").trim();
		if (!display) continue;
		const norm = normalizeSessionSearchText(display);
		if (!norm) continue;
		all.push({ role: m.type, display, norm });
		totalChars += display.length;
	}
	if (totalChars <= MAX_SESSION_INDEX_CHARS || all.length <= 2) {
		return all;
	}

	// Keep the earliest turns (opening prompt/context) plus newest turns within budget.
	const head: SearchableSessionEntry[] = [];
	let headChars = 0;
	let headEnd = 0;
	while (headEnd < all.length && headChars + all[headEnd]!.display.length <= HEAD_BUDGET_CHARS) {
		const entry = all[headEnd]!;
		head.push(entry);
		headChars += entry.display.length;
		headEnd++;
	}

	const tail: SearchableSessionEntry[] = [];
	let tailChars = 0;
	for (let i = all.length - 1; i >= headEnd; i--) {
		const entry = all[i]!;
		if (tailChars > 0 && tailChars + entry.display.length > TAIL_BUDGET_CHARS) break;
		tail.unshift(entry);
		tailChars += entry.display.length;
	}
	return [...head, ...tail];
}

export interface IndexableSessionTarget {
	id: string;
	cwd?: string;
	mtimeMs?: number;
	searchEntries?: SearchableSessionEntry[];
}

export interface HydrateSessionSearchOptions {
	cwd: string;
	sessions: readonly IndexableSessionTarget[];
	isActive: () => boolean;
	onUpdate: (done: number, total: number) => void;
	batchSize?: number;
	home?: string;
}

/**
 * Populate searchEntries synchronously from cache where fresh, then stream
 * remaining sessions asynchronously in small batches without blocking key input.
 */
export function hydrateSessionSearchIndex(opts: HydrateSessionSearchOptions): {
	done: number;
	total: number;
} {
	const total = opts.sessions.length;
	const pending: IndexableSessionTarget[] = [];
	let done = 0;

	for (const session of opts.sessions) {
		if (session.searchEntries) {
			done++;
			continue;
		}
		const sessionCwd = session.cwd ?? opts.cwd;
		const mtime = session.mtimeMs ?? 0;
		const cached = sessionSearchCache.get(cacheKey(sessionCwd, session.id));
		if (cached && mtime > 0 && cached.mtimeMs === mtime) {
			session.searchEntries = cached.entries;
			done++;
		} else {
			pending.push(session);
		}
	}

	if (pending.length === 0) {
		return { done, total };
	}

	const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
	let cursor = 0;

	const runBatch = async (): Promise<void> => {
		if (!opts.isActive()) return;
		const slice = pending.slice(cursor, cursor + batchSize);
		cursor += slice.length;

		await Promise.all(
			slice.map(async (session) => {
				const sessionCwd = session.cwd ?? opts.cwd;
				try {
					const msgs = await readSessionAsync(session.id, sessionCwd, opts.home);
					const entries = extractSessionSearchEntries(msgs);
					session.searchEntries = entries;
					if ((session.mtimeMs ?? 0) > 0) {
						setCachedIndex(sessionCwd, session.id, session.mtimeMs!, entries);
					}
				} catch {
					session.searchEntries = [];
				}
				done++;
			}),
		);

		if (!opts.isActive()) return;
		opts.onUpdate(done, total);

		if (cursor < pending.length) {
			setTimeout(() => {
				void runBatch();
			}, 0);
		}
	};

	setTimeout(() => {
		void runBatch();
	}, 0);

	return { done, total };
}
