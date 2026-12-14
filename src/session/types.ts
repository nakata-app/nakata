// Svelka session types, superset of ConversationMessage that adds
// timestamp and optional metadata, as required by the JSONL store spec.

import type { ConversationMessage } from "../types/core.ts";

/**
 * A persisted message: every ConversationMessage field plus
 * timestamp (ISO 8601) and optional metadata bag.
 * We use an intersection so the discriminated-union stays intact.
 */
export type PersistedMessage = ConversationMessage & {
	timestamp: string; // ISO 8601
	metadata?: Record<string, unknown>;
};

/** Returned by createSession. */
export interface SessionHandle {
	id: string;
	path: string;
}

/** Optional bounds and ordering for listSessions. */
export interface ListSessionsOptions {
	limit?: number;
	order?: "recent" | "sequence";
	/** Include archived sessions; normal session lists keep them out of the active view. */
	includeArchived?: boolean;
	/** Skip transcript-prefix reads when the caller only needs ids and metadata. */
	includeFirstUserLine?: boolean;
}

/** Entry returned by listSessions. */
export interface SessionListEntry {
	id: string;
	path: string;
	mtimeMs: number;
	/** Epoch ms when the session was first created/opened. */
	createdAt?: number;
	/** Raw text of the first 'user' line found, for display purposes. */
	firstUserLine: string | undefined;
	/** Monotonic project-level sequence number (1-based), from meta.json. */
	seq?: number;
	/** Optional user-given title from meta.json (populated by JSONL listSessions). */
	title?: string;
	/** Epoch ms when the session was closed (process exit). Undefined for live/never-closed sessions. */
	closedAt?: number;
	/** Epoch ms when the user archived the session. Undefined while active. */
	archivedAt?: number;
}
