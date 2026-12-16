// Offline digests of recently closed sessions.
//
// When the provider connection drops mid-turn the user often cannot read the
// last reply. Calling a model for a recap is useless (network is the problem),
// so this module builds a short, deterministic card from the on-disk JSONL
// transcripts of the last N closed sessions (excluding the live one).

import type { ConversationMessage } from "../types/core.ts";
import { listSessions, readSession, resolveSessionPath } from "./store.ts";
import { loadPreviousSummary, loadSavedRecap } from "./summary.ts";
import { loadSessionMeta } from "./meta.ts";
import { runtimeHome } from "../profile/runtime.ts";

export const CLOSED_DIGEST_DEFAULT_LIMIT = 2;
/** Skip empty/harness stubs unless nothing else is available. */
export const CLOSED_DIGEST_MIN_USER_MSGS = 1;

export interface SessionDigest {
	id: string;
	mtimeMs: number;
	title?: string;
	recap?: string;
	messageCount: number;
	userCount: number;
	firstUser: string | null;
	lastUser: string | null;
	lastAssistant: string | null;
}

/** Pull plain text out of a message content field (string or content-block array). */
export function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const block of content) {
			if (typeof block === "string") parts.push(block);
			else if (
				block &&
				typeof block === "object" &&
				typeof (block as { text?: unknown }).text === "string"
			) {
				parts.push((block as { text: string }).text);
			}
		}
		return parts.join(" ");
	}
	return "";
}

/** Collapse whitespace and clip for card display. */
export function clipText(s: string, max = 120): string {
	const one = s.replace(/\s+/g, " ").trim();
	if (one.length <= max) return one;
	return `${one.slice(0, Math.max(0, max - 3))}...`;
}

/**
 * Pure digest of an already-loaded transcript. No disk, no model.
 * Assistant tool-only turns (empty content) are skipped for lastAssistant.
 */
export function digestMessages(
	messages: ConversationMessage[],
): Pick<
	SessionDigest,
	"messageCount" | "userCount" | "firstUser" | "lastUser" | "lastAssistant"
> {
	let firstUser: string | null = null;
	let lastUser: string | null = null;
	let lastAssistant: string | null = null;
	let userCount = 0;
	for (const m of messages) {
		const text = extractMessageText(
			(m as { content?: unknown }).content,
		).trim();
		if (m.type === "user") {
			if (!text) continue;
			userCount++;
			if (firstUser === null) firstUser = text;
			lastUser = text;
		} else if (m.type === "assistant") {
			if (!text) continue;
			lastAssistant = text;
		}
	}
	return {
		messageCount: messages.length,
		userCount,
		firstUser,
		lastUser,
		lastAssistant,
	};
}

/**
 * True when the error looks like a dropped provider connection / transport
 * failure (not a model refusal, not a user Esc interrupt).
 */
export function isConnectionDropError(err: unknown): boolean {
	const msg =
		err instanceof Error
			? `${err.name} ${err.message}`
			: typeof err === "string"
				? err
				: String(err ?? "");
	const s = msg.toLowerCase();
	// User-facing Esc path is handled separately (turnAc.signal.aborted); still
	// exclude obvious interrupt strings so a stray "aborted" alone is not enough.
	if (/\binterrupted\b/.test(s) && !/connection|network|socket|econn|etimedout|fetch/.test(s)) {
		return false;
	}
	return (
		/\beconn(reset|refused|aborted)\b/.test(s) ||
		/\benotfound\b/.test(s) ||
		/\betimedout\b/.test(s) ||
		/\bund_err_/.test(s) ||
		/\bsocket hang up\b/.test(s) ||
		/\bfetch failed\b/.test(s) ||
		/\bnetwork\b/.test(s) ||
		/\bconnection (reset|refused|closed|lost|error|terminated|aborted)\b/.test(
			s,
		) ||
		/\bdisconnected\b/.test(s) ||
		/\bprovider stream error\b/.test(s) ||
		/\bapi connection\b/.test(s) ||
		/\b(502|503|504)\b/.test(s) ||
		/\btls\b/.test(s) ||
		/\bssl\b/.test(s) ||
		/\bdns\b/.test(s)
	);
}

export interface ListClosedDigestsOptions {
	/** Live session id to exclude (still open, not "closed"). */
	excludeId?: string;
	/** How many closed sessions to digest (default 2). */
	limit?: number;
	home?: string;
	/** Minimum user messages to count as a real session (default 1). */
	minUserMessages?: number;
}

/**
 * Last N closed sessions for `cwd`, most recent first, offline digests.
 * Prefers sessions with at least `minUserMessages` user turns; if fewer than
 * `limit` qualify, fills with remaining sessions by mtime so the card is never
 * empty when any history exists.
 */
export function listClosedSessionDigests(
	cwd: string,
	opts: ListClosedDigestsOptions = {},
): SessionDigest[] {
	const limit = Math.max(1, opts.limit ?? CLOSED_DIGEST_DEFAULT_LIMIT);
	const minUser = opts.minUserMessages ?? CLOSED_DIGEST_MIN_USER_MSGS;
	const home = opts.home ?? runtimeHome();
	const all = listSessions(cwd, home).filter((s) => s.id !== opts.excludeId);

	const digests: SessionDigest[] = [];
	const weak: SessionDigest[] = [];

	for (const s of all) {
		if (digests.length >= limit) break;
		const msgs = readSession(s.id, cwd, home) as ConversationMessage[];
		const body = digestMessages(msgs);
		const title = loadSessionMeta(cwd, s.id, home).title;
		const spath = resolveSessionPath(cwd, s.id, home);
		const recap = (loadSavedRecap(spath) || loadPreviousSummary(spath)).trim() || undefined;
		const entry: SessionDigest = {
			id: s.id,
			mtimeMs: s.mtimeMs,
			title,
			recap,
			...body,
		};
		if (body.userCount >= minUser) digests.push(entry);
		else weak.push(entry);
	}

	if (digests.length < limit) {
		for (const w of weak) {
			if (digests.length >= limit) break;
			// Avoid double-counting if weak somehow overlaps (it shouldn't).
			if (digests.some((d) => d.id === w.id)) continue;
			digests.push(w);
		}
	}

	// If the preferred filter skipped everything while limit not filled, weak
	// already filled above. Still scan remaining if needed (minUser filtered
	// during the first loop only up to when digests filled).
	if (digests.length < limit) {
		for (const s of all) {
			if (digests.length >= limit) break;
			if (digests.some((d) => d.id === s.id)) continue;
			const msgs = readSession(s.id, cwd, home) as ConversationMessage[];
			const body = digestMessages(msgs);
			const title = loadSessionMeta(cwd, s.id, home).title;
			const spath = resolveSessionPath(cwd, s.id, home);
			const recap = (loadSavedRecap(spath) || loadPreviousSummary(spath)).trim() || undefined;
			digests.push({
				id: s.id,
				mtimeMs: s.mtimeMs,
				title,
				recap,
				...body,
			});
		}
	}

	return digests.slice(0, limit);
}

/** Pure: render digests as a system card (no model, no I/O). */
export function formatClosedSessionsCard(
	digests: SessionDigest[],
	reason = "Connection dropped. Last closed sessions:",
): string {
	const lines = ["────────────────────────", "", reason, ""];
	if (digests.length === 0) {
		lines.push("(no prior sessions in this directory)");
		return lines.join("\n");
	}
	digests.forEach((d, i) => {
		const when = new Date(d.mtimeMs)
			.toISOString()
			.replace("T", " ")
			.slice(0, 16);
		const label = d.title ? clipText(d.title, 48) : d.id.slice(0, 8);
		lines.push(
			`[${i + 1}] ${label}  ${when}  (${d.messageCount} msgs, ${d.userCount} user)`,
		);
		if (d.recap) {
			for (const rLine of d.recap.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 6)) {
				lines.push(`  ${clipText(rLine, 220)}`);
			}
		} else {
			if (d.firstUser) lines.push(`  first: ${clipText(d.firstUser, 220)}`);
			if (d.lastUser && d.lastUser !== d.firstUser) {
				lines.push(`  last:  ${clipText(d.lastUser, 220)}`);
			}
			if (d.lastAssistant) lines.push(`  reply: ${clipText(d.lastAssistant, 220)}`);
		}
		lines.push(`  resume: /resume ${d.id.slice(0, 8)}`);
		lines.push("");
	});
	lines.push("Offline digest (no model). /recap closed to refresh.");
	return lines.join("\n").trimEnd();
}
