import { loadSessionMeta } from "../session/meta.ts";
import { listSessions } from "../session/store.ts";
import { extractSessionSummary } from "./session-panel-model.ts";
import type { SessionTabItem, WelcomeSessionCard } from "./view-state.ts";

export const WELCOME_MAX_SESSIONS = 3;

// Session input can contain pasted terminal screenshots. Keep prompt titles
// readable instead of letting ANSI/control characters or block-art consume the
// Recent sessions card.
function cleanWelcomeTitle(text: string): string {
	return text
		.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "")
		.replace(/[\u2500-\u259f]+/g, " ")
		.replace(/[\u2580-\u259f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Short title (max ~45 chars) from a session's first user line. */
export function generateWelcomeTitle(raw: string | undefined): string {
	const text = cleanWelcomeTitle(extractSessionSummary(raw));
	if (text === "(empty)") return "";
	let cleaned = text.replace(/\s+/g, " ").trim();
	cleaned = cleaned.replace(/^#\s*/, "").trim();
	if (!cleaned || /^\d+$/.test(cleaned)) return "";
	const match = cleaned.match(/^(.+?)[.!?](?:\s|$)/);
	const firstSentence = match ? match[1].trim() : cleaned;
	if (firstSentence.length <= 45) return firstSentence;
	const truncated = firstSentence.slice(0, 45);
	const lastSpace = truncated.lastIndexOf(" ");
	return lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated.slice(0, 42);
}

/**
 * Recent sessions for the empty-screen welcome cards (tui1 WelcomeTips parity).
 * Store order is authoritative: latest closed/seen first, capped at WELCOME_MAX_SESSIONS.
 */
export function loadRecentWelcomeSessions(cwd: string): WelcomeSessionCard[] {
	try {
		return listSessions(cwd, undefined, {
			limit: WELCOME_MAX_SESSIONS,
		})
			.map((s) => {
				const meta = s.path.endsWith(".sqlite") ? loadSessionMeta(cwd, s.id) : { title: s.title, seq: s.seq };
				const text = cleanWelcomeTitle(extractSessionSummary(s.firstUserLine));
				const title = meta.title ? cleanWelcomeTitle(meta.title) : generateWelcomeTitle(text);
				return {
					id: s.id,
					seq: meta.seq ?? s.seq,
					title: title || text.slice(0, 45) || "(empty)",
				};
			})
			.slice(0, WELCOME_MAX_SESSIONS);
	} catch {
		return [];
	}
}

const SYNTHETIC_TAB_NOISE_RE =
	/^(?:reply with\b|respond with\b|output only\b|return (?:a )?json\b|ping\.\s*what model|smoke[- ]?test|test\s+prompt|say\s+(?:hi|hello|ok|pong)\b|what is \d+\s*[*+\-/]\s*\d+\??$)/i;

function isNoisyTabTitle(title: string): boolean {
	const t = title.trim();
	if (!t || t === "(empty)") return true;
	if (t.length <= 1) return true;
	return SYNTHETIC_TAB_NOISE_RE.test(t);
}

function resolveTabTitle(
	metaTitle: string | undefined,
	firstUserLine: string | undefined,
): string {
	const text = cleanWelcomeTitle(extractSessionSummary(firstUserLine));
	const title = (metaTitle ? cleanWelcomeTitle(metaTitle) : generateWelcomeTitle(text)) || text.slice(0, 36);
	return title === "(empty)" ? "" : title;
}

/**
 * Load the current session plus up to `limit - 1` most recent meaningful sessions
 * in `cwd` for the top session tab strip, filtering automated probe/test noise
 * and collapsing duplicate greeting titles.
 */
export function loadSessionTabs(
	cwd: string,
	currentId: string,
	limit = 5,
): SessionTabItem[] {
	try {
		const raw = listSessions(cwd, undefined, { limit: Math.max(limit * 8, 40) });
		let currentTab: SessionTabItem | null = null;
		const others: SessionTabItem[] = [];
		const seenTitles = new Set<string>();
		const maxOthers = Math.max(0, limit - 1);
		for (const s of raw) {
			if (currentTab && others.length >= maxOthers) break;
			const meta = s.path.endsWith(".sqlite") ? loadSessionMeta(cwd, s.id) : { title: s.title, seq: s.seq };
			const title = resolveTabTitle(meta.title, s.firstUserLine);
			if (s.id === currentId) {
				currentTab = {
					id: s.id,
					seq: meta.seq ?? s.seq,
					title: title || "New session",
					active: true,
				};
				if (title) seenTitles.add(title.toLowerCase());
				continue;
			}
			if (others.length >= maxOthers) continue;
			if (isNoisyTabTitle(title)) continue;
			const key = title.toLowerCase();
			if (seenTitles.has(key)) continue;
			seenTitles.add(key);
			others.push({
				id: s.id,
				seq: meta.seq ?? s.seq,
				title,
				active: false,
			});
		}
		if (!currentTab) {
			const meta = loadSessionMeta(cwd, currentId);
			const title = meta.title ? cleanWelcomeTitle(meta.title) : "";
			currentTab = {
				id: currentId,
				seq: meta.seq,
				title: title || "New session",
				active: true,
			};
		}
		return [currentTab, ...others.slice(0, Math.max(0, limit - 1))];
	} catch {
		return [{ id: currentId, title: "New session", active: true }];
	}
}

/**
 * Synchronize open session tabs in O(1) without scanning the project directory
 * (`listSessions`) or shuffling existing slots when the user switches tabs.
 * Keeps newly created in-memory tabs alive even before their first message is
 * persisted to disk, and refreshes titles in place as topics appear.
 */
export function syncSessionTabs(
	existing: readonly SessionTabItem[],
	cwd: string,
	activeId: string,
	options?: { limit?: number; activeTitleFallback?: string },
): SessionTabItem[] {
	const limit = options?.limit ?? 5;
	if (existing.length === 0) {
		return loadSessionTabs(cwd, activeId, limit);
	}
	const readMetaFast = (id: string): { title: string; seq?: number } => {
		try {
			const meta = loadSessionMeta(cwd, id);
			const title = meta.title ? cleanWelcomeTitle(meta.title) : "";
			return { title: title === "(empty)" ? "" : title, seq: meta.seq };
		} catch {
			return { title: "" };
		}
	};

	const fallbackClean = options?.activeTitleFallback
		? generateWelcomeTitle(options.activeTitleFallback)
		: "";
	let foundActive = false;
	const updated: SessionTabItem[] = existing.map((tab) => {
		const isActive = tab.id === activeId;
		if (isActive) foundActive = true;
		const needMeta = !tab.title || tab.title === "New session" || tab.seq === undefined;
		const meta = needMeta ? readMetaFast(tab.id) : { title: "", seq: tab.seq };
		const nextTitle =
			meta.title ||
			(isActive && fallbackClean ? fallbackClean : "") ||
			(tab.title && tab.title !== "New session" ? tab.title : "") ||
			"New session";
		return {
			id: tab.id,
			seq: meta.seq ?? tab.seq,
			title: nextTitle,
			active: isActive,
		};
	});

	if (!foundActive) {
		const meta = readMetaFast(activeId);
		const newTab: SessionTabItem = {
			id: activeId,
			seq: meta.seq,
			title: meta.title || fallbackClean || "New session",
			active: true,
		};
		updated.push(newTab);
		while (updated.length > limit) {
			const dropIdx = updated.findIndex((t) => !t.active);
			if (dropIdx < 0) break;
			updated.splice(dropIdx, 1);
		}
	}

	return updated;
}

/**
 * Remove a tab from the session tab strip (never deletes the session on disk).
 * If the closed tab was active, returns the neighboring tab id to activate next.
 */
export function removeSessionTab(
	existing: readonly SessionTabItem[],
	idToRemove: string,
): { tabs: SessionTabItem[]; nextActiveId: string | null } {
	if (existing.length <= 1) {
		return { tabs: [...existing], nextActiveId: null };
	}
	const idx = existing.findIndex((t) => t.id === idToRemove);
	if (idx < 0) {
		return { tabs: [...existing], nextActiveId: null };
	}
	const wasActive = Boolean(existing[idx]?.active);
	const remaining = existing.filter((t) => t.id !== idToRemove).map((t) => ({ ...t }));
	if (!wasActive || remaining.length === 0) {
		return { tabs: remaining, nextActiveId: null };
	}
	const nextIdx = Math.min(idx, remaining.length - 1);
	remaining[nextIdx]!.active = true;
	return { tabs: remaining, nextActiveId: remaining[nextIdx]!.id };
}
