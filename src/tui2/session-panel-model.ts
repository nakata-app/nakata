// Session-panel and session-picker projection shared by input handlers and rendering.
// Keep runtime-import-free (only `import type`), verified by view-boundaries.test.ts.
import type {
	SearchableSessionEntry,
	SessionPanelView,
	SessionPickerRow,
	SessionPickerTab,
	SessionPickerView,
} from "./view-state.ts";

const INJECTED_USER_BLOCK_MARKERS = [
	"\n\n[compiled task context]",
	"\n[compiled task context]",
	"[compiled task context]",
	"\n\n[dispatch hint]",
	"\n[dispatch hint]",
	"[dispatch hint]",
	"\n\n[hook context]",
	"\n[hook context]",
	"[hook context]",
	"\n\n[dynamic task context]",
	"\n[dynamic task context]",
	"[dynamic task context]",
	"\n\n[standing user preferences",
	"\n[standing user preferences",
	"[standing user preferences",
];

function stripInjectedUserBlocks(text: string): string {
	let out = text;
	for (const marker of INJECTED_USER_BLOCK_MARKERS) {
		const at = out.indexOf(marker);
		if (at !== -1) out = out.slice(0, at);
	}
	return out.trimEnd();
}

function decodeStoredUserText(raw: string | undefined): string {
	if (!raw) return "";
	const trimmed = raw.trim();
	if (trimmed.startsWith("{")) {
		try {
			const obj = JSON.parse(trimmed) as { content?: unknown };
			let text = "";
			if (typeof obj.content === "string") {
				text = obj.content;
			} else if (Array.isArray(obj.content)) {
				text = obj.content
					.map((b: { text?: string }) => b?.text ?? "")
					.filter(Boolean)
					.join(" ");
			}
			return text;
		} catch {
			return trimmed;
		}
	}
	return trimmed;
}

/** Extract a one-line summary from a session's first user line (raw JSON or plain text). */
export function extractSessionSummary(raw: string | undefined): string {
	if (!raw) return "(empty)";
	const decoded = stripInjectedUserBlocks(decodeStoredUserText(raw));
	const firstLine = decoded.split("\n")[0]?.trim() ?? "";
	return firstLine.length > 0 ? firstLine : "(empty)";
}

export function sessionAge(mtimeMs: number): string {
	const elapsed = Math.max(0, Date.now() - mtimeMs);
	if (elapsed < 60_000) return "now";
	if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
	if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
	return `${Math.floor(elapsed / 86_400_000)}d`;
}

const TR_FOLD: Record<string, string> = {
	ı: "i",
	ş: "s",
	ğ: "g",
	ü: "u",
	ö: "o",
	ç: "c",
};

/** Case- and Turkish-diacritic-safe search normalization with collapsed whitespace. */
export function normalizeSessionSearchText(text: string): string {
	return text
		.toLowerCase()
		.replace(/\u0307/g, "")
		.replace(/[ışğüöç]/g, (ch) => TR_FOLD[ch] ?? ch)
		.replace(/\s+/g, " ")
		.trim();
}

const ASCII_ONLY_RE = /[^\x20-\x7e]/;

/** Punctuation-tolerant view of normalized text so sentences match across punctuation differences. */
function looseText(norm: string): string {
	const cleaned = ASCII_ONLY_RE.test(norm)
		? norm.replace(/[^a-zA-Z0-9#@:/_-]+/g, " ")
		: norm.replace(/[^\p{L}\p{N}#@:/_-]+/gu, " ");
	return cleaned.replace(/\s+/g, " ").trim();
}

function tokenizeWords(norm: string): string[] {
	if (!norm) return [];
	return (ASCII_ONLY_RE.test(norm)
		? norm.split(/[^a-zA-Z0-9]+/)
		: norm.split(/[^\p{L}\p{N}]+/u)
	).filter(Boolean);
}

/** Match shortcut/initialism (e.g. "nm" -> "nakata mobile", "cli res" -> "nakata cli resume"). */
function matchesShortcutWords(words: string[], qTerms: string[]): boolean {
	if (words.length === 0 || qTerms.length === 0) return false;

	// Multi-token word-prefix shortcut: every query token is a prefix of a distinct word.
	if (qTerms.length > 1) {
		const used = new Set<number>();
		for (const qt of qTerms) {
			let found = -1;
			for (let i = 0; i < words.length; i++) {
				if (!used.has(i) && words[i]!.startsWith(qt)) {
					found = i;
					break;
				}
			}
			if (found < 0) return false;
			used.add(found);
		}
		return true;
	}

	const token = qTerms[0]!;
	if (token.length < 2) return false;

	// Acronym / initialism match across word starts (e.g. "nm" -> "nakata mobile",
	// "ncr" -> "nakata cli resume", "rk" -> "resume konusma").
	if (token.length <= 8 && words.length >= token.length) {
		let ti = 0;
		for (let wi = 0; wi < words.length && ti < token.length; wi++) {
			if (words[wi]![0] === token[ti]) ti++;
		}
		if (ti === token.length) return true;
	}

	// Compact word-boundary prefix match (e.g. "nakmob" -> "nakata" + "mobile").
	if (token.length >= 3 && words.length >= 2) {
		for (let split = 1; split < token.length; split++) {
			const left = token.slice(0, split);
			const right = token.slice(split);
			if (left.length >= 2 && right.length >= 2) {
				let li = -1;
				for (let wi = 0; wi < words.length; wi++) {
					if (words[wi]!.startsWith(left)) {
						li = wi;
						break;
					}
				}
				if (li >= 0) {
					for (let wi = li + 1; wi < words.length; wi++) {
						if (words[wi]!.startsWith(right)) return true;
					}
				}
			}
		}
	}

	// Tight ordered fuzzy subsequence inside a single word or short header (e.g. "rsme" -> "resume").
	if (token.length >= 3) {
		for (const word of words) {
			if (word.length < token.length || word[0] !== token[0]) continue;
			let qi = 0;
			for (let wi = 0; wi < word.length && qi < token.length; wi++) {
				if (word[wi] === token[qi]) qi++;
			}
			if (qi === token.length && word.length <= token.length * 2 + 2) {
				return true;
			}
		}
	}

	return false;
}

/** Trim a display string cleanly around a normalized search term for UI previews. */
export function clipSearchSnippet(
	display: string,
	needleNorm: string,
	maxLen = 104,
): string {
	const clean = display.replace(/\s+/g, " ").trim();
	if (!clean) return "";
	if (clean.length <= maxLen) return clean;
	const norm = normalizeSessionSearchText(clean);
	let at = needleNorm ? norm.indexOf(needleNorm) : -1;
	if (at < 0 && needleNorm) {
		const firstWord = tokenizeWords(needleNorm)[0] ?? "";
		if (firstWord) at = norm.indexOf(firstWord);
	}
	if (at < 0) return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
	const lead = Math.min(28, Math.floor((maxLen - needleNorm.length) / 3));
	const start = Math.max(0, at - Math.max(0, lead));
	const end = Math.min(clean.length, start + maxLen);
	const adjStart = end - start < maxLen ? Math.max(0, end - maxLen) : start;
	const prefix = adjStart > 0 ? "…" : "";
	const suffix = end < clean.length ? "…" : "";
	return `${prefix}${clean.slice(adjStart, end).trim()}${suffix}`;
}

export interface SearchableSessionItem {
	id: string;
	seq?: number;
	title?: string;
	label?: string;
	firstUserLine?: string;
	workspaceLabel?: string;
	source?: "local" | "claude" | "codex" | "hermes";
	workState?: string[];
	lastContent?: string;
	recap?: string;
	searchEntries?: SearchableSessionEntry[];
}

export interface SessionSearchMatch {
	/** 0 = header exact, 1 = chat exact, 2 = all words in one field/turn, 3 = id/#seq or cross-turn all words, 4 = shortcut/acronym/fuzzy. */
	tier: 0 | 1 | 2 | 3 | 4;
	inTranscript: boolean;
	snippet?: string;
	source?: "you" | "assistant" | "title" | "goal";
	messageNumber?: number;
	messageTotal?: number;
}

export interface MatchedSessionItem<T extends SearchableSessionItem> {
	item: T;
	match: SessionSearchMatch;
}

interface PreparedHeaderCandidate {
	source: "title" | "you" | "goal";
	display: string;
	norm: string;
	loose: string;
	words?: string[];
}

interface PreparedTranscriptCandidate {
	source: "you" | "assistant";
	display: string;
	norm: string;
	loose: string;
	words?: string[];
	messageNumber: number;
	messageTotal: number;
}

interface PreparedSession {
	id: string;
	seq: number | undefined;
	idNorm: string;
	seqText: string;
	seqHash: string;
	source: SearchableSessionItem["source"];
	title: string | undefined;
	firstUserLine: string | undefined;
	label: string | undefined;
	workspaceLabel: string | undefined;
	workState: string[] | undefined;
	workStateLen: number;
	lastContent: string | undefined;
	recap: string | undefined;
	searchEntries: SearchableSessionEntry[] | undefined;
	searchEntriesLen: number;
	headers: PreparedHeaderCandidate[];
	transcript: PreparedTranscriptCandidate[];
}

const preparedSessionCache = new WeakMap<SearchableSessionItem, PreparedSession>();

function getCandidateWords(candidate: { norm: string; words?: string[] }): string[] {
	return (candidate.words ??= tokenizeWords(candidate.norm));
}

function buildHeaderCandidates(item: SearchableSessionItem): PreparedHeaderCandidate[] {
	const out: PreparedHeaderCandidate[] = [];
	const push = (source: "title" | "you" | "goal", text: string | undefined) => {
		if (!text) return;
		const display = text.replace(/\s+/g, " ").trim();
		if (!display) return;
		const norm = normalizeSessionSearchText(display);
		if (!norm) return;
		out.push({ source, display, norm, loose: looseText(norm) });
	};
	push("title", item.title);
	const rawFirst = item.firstUserLine
		? stripInjectedUserBlocks(decodeStoredUserText(item.firstUserLine))
		: "";
	push("you", rawFirst || item.label);
	if (item.label && rawFirst && normalizeSessionSearchText(item.label) !== normalizeSessionSearchText(rawFirst)) {
		push("you", item.label);
	}
	if (item.workspaceLabel) push("title", item.workspaceLabel);
	if (item.workState) {
		for (const wsLine of item.workState) push("goal", wsLine);
	}
	return out;
}

function buildTranscriptCandidates(item: SearchableSessionItem): PreparedTranscriptCandidate[] {
	if (item.searchEntries && item.searchEntries.length > 0) {
		const total = item.searchEntries.length;
		return item.searchEntries.map((entry, idx) => ({
			source: entry.role === "user" ? "you" : "assistant",
			display: entry.display,
			norm: entry.norm,
			loose: looseText(entry.norm),
			messageNumber: idx + 1,
			messageTotal: total,
		}));
	}
	const fallback: PreparedTranscriptCandidate[] = [];
	for (const text of [item.lastContent, item.recap]) {
		if (!text) continue;
		const display = text.replace(/\s+/g, " ").trim();
		const norm = normalizeSessionSearchText(display);
		if (display && norm) {
			fallback.push({
				source: "assistant",
				display,
				norm,
				loose: looseText(norm),
				messageNumber: fallback.length + 1,
				messageTotal: 1,
			});
		}
	}
	for (const f of fallback) f.messageTotal = fallback.length;
	return fallback;
}

function getPreparedSession(item: SearchableSessionItem): PreparedSession {
	const searchEntriesLen = item.searchEntries?.length ?? 0;
	const workStateLen = item.workState?.length ?? 0;
	const cached = preparedSessionCache.get(item);
	if (
		cached &&
		cached.searchEntries === item.searchEntries &&
		cached.searchEntriesLen === searchEntriesLen &&
		cached.title === item.title &&
		cached.firstUserLine === item.firstUserLine &&
		cached.label === item.label &&
		cached.workspaceLabel === item.workspaceLabel &&
		cached.workState === item.workState &&
		cached.workStateLen === workStateLen &&
		cached.lastContent === item.lastContent &&
		cached.recap === item.recap &&
		cached.id === item.id &&
		cached.seq === item.seq &&
		cached.source === item.source
	) {
		return cached;
	}
	const prepared: PreparedSession = {
		id: item.id,
		seq: item.seq,
		idNorm: item.id.toLowerCase(),
		seqText: item.seq != null ? `${item.seq}` : "",
		seqHash: item.seq != null ? `#${item.seq}` : "",
		source: item.source,
		title: item.title,
		firstUserLine: item.firstUserLine,
		label: item.label,
		workspaceLabel: item.workspaceLabel,
		workState: item.workState,
		workStateLen,
		lastContent: item.lastContent,
		recap: item.recap,
		searchEntries: item.searchEntries,
		searchEntriesLen,
		headers: buildHeaderCandidates(item),
		transcript: buildTranscriptCandidates(item),
	};
	preparedSessionCache.set(item, prepared);
	return prepared;
}

type QueryScope = "all" | "title" | "you" | "assistant" | "id" | "seq";

interface CompiledQuery {
	scope: QueryScope;
	q: string;
	sourceFilter?: string;
	qLoose: string;
	terms: string[];
	longestTerm: string;
	qWords: string[];
}

function parseQueryShortcut(q: string): { scope: QueryScope; body: string; sourceFilter?: string } {
	if (q.startsWith("@")) {
		const sp = q.indexOf(" ");
		const src = (sp >= 0 ? q.slice(1, sp) : q.slice(1)).trim();
		const rest = sp >= 0 ? q.slice(sp + 1).trim() : "";
		if (src === "claude" || src === "codex" || src === "hermes" || src === "local") {
			return { scope: "all", body: rest, sourceFilter: src };
		}
	}
	if (/^#\d+$/.test(q)) {
		return { scope: "seq", body: q.slice(1) };
	}
	const colon = /^(title|t|you|me|u|ai|bot|a|id):(.*)$/.exec(q);
	if (colon) {
		const prefix = colon[1]!;
		const body = colon[2]!.trim();
		if (prefix === "title" || prefix === "t") return { scope: "title", body };
		if (prefix === "you" || prefix === "me" || prefix === "u") return { scope: "you", body };
		if (prefix === "ai" || prefix === "bot" || prefix === "a") return { scope: "assistant", body };
		if (prefix === "id") return { scope: "id", body };
	}
	return { scope: "all", body: q };
}

function compileSessionQuery(normalized: string): CompiledQuery {
	const parsed = parseQueryShortcut(normalized);
	const q = parsed.body;
	const qLoose = q ? looseText(q) : "";
	const terms = q ? (qLoose || q).split(" ").filter(Boolean) : [];
	const longestTerm = terms.length > 0
		? terms.reduce((a, b) => (b.length > a.length ? b : a), terms[0]!)
		: "";
	const qWords = q ? tokenizeWords(q) : [];
	return {
		scope: parsed.scope,
		q,
		sourceFilter: parsed.sourceFilter,
		qLoose,
		terms,
		longestTerm,
		qWords,
	};
}

function matchPreparedSession(
	prepared: PreparedSession,
	compiled: CompiledQuery,
): SessionSearchMatch | null {
	if (compiled.sourceFilter && (prepared.source ?? "local") !== compiled.sourceFilter) {
		return null;
	}
	const q = compiled.q;
	if (!q) return { tier: 0, inTranscript: false };

	const { idNorm, seqText, seqHash } = prepared;

	if (compiled.scope === "seq") {
		if (seqText === q) return { tier: 0, inTranscript: false };
		if (seqText.startsWith(q) || seqText.includes(q)) return { tier: 3, inTranscript: false };
		return null;
	}
	if (compiled.scope === "id") {
		if (idNorm.startsWith(q)) return { tier: 0, inTranscript: false };
		if (idNorm.includes(q)) return { tier: 3, inTranscript: false };
		return null;
	}

	const headers =
		compiled.scope === "you"
			? prepared.headers.filter((h) => h.source === "you")
			: compiled.scope === "assistant"
				? []
				: prepared.headers;
	const transcript =
		compiled.scope === "title"
			? []
			: compiled.scope === "you"
				? prepared.transcript.filter((t) => t.source === "you")
				: compiled.scope === "assistant"
					? prepared.transcript.filter((t) => t.source === "assistant")
					: prepared.transcript;

	const { qLoose, terms, longestTerm, qWords } = compiled;

	// Tier 0: exact phrase/sentence in header / title / first prompt / goal.
	for (const h of headers) {
		if (h.norm.includes(q) || (qLoose && h.loose.includes(qLoose))) {
			return {
				tier: 0,
				inTranscript: false,
				source: h.source,
				snippet: clipSearchSnippet(h.display, q),
			};
		}
	}

	// Tier 1: exact phrase/sentence anywhere in the chat transcript.
	for (const t of transcript) {
		if (t.norm.includes(q) || (qLoose && t.loose.includes(qLoose))) {
			return {
				tier: 1,
				inTranscript: true,
				source: t.source,
				snippet: clipSearchSnippet(t.display, q),
				messageNumber: t.messageNumber,
				messageTotal: t.messageTotal,
			};
		}
	}

	if (terms.length > 1) {
		// Tier 2: all query words within a single header or single chat message.
		for (const h of headers) {
			if (terms.every((term) => h.norm.includes(term) || h.loose.includes(term))) {
				return {
					tier: 2,
					inTranscript: false,
					source: h.source,
					snippet: clipSearchSnippet(h.display, longestTerm),
				};
			}
		}
		for (const t of transcript) {
			if (terms.every((term) => t.norm.includes(term) || t.loose.includes(term))) {
				return {
					tier: 2,
					inTranscript: true,
					source: t.source,
					snippet: clipSearchSnippet(t.display, longestTerm),
					messageNumber: t.messageNumber,
					messageTotal: t.messageTotal,
				};
			}
		}
	}

	// Tier 3a: session id or #seq match (only in unscoped queries).
	if (
		compiled.scope === "all" &&
		(idNorm.includes(q) || (seqText && (seqText.includes(q) || seqHash.includes(q))))
	) {
		return { tier: 3, inTranscript: false };
	}

	// Tier 3b: multi-word query spanning multiple turns across the conversation.
	if (terms.length > 1) {
		const termMatched = (term: string): boolean => {
			for (const h of headers) {
				if (h.norm.includes(term) || h.loose.includes(term)) return true;
			}
			for (const t of transcript) {
				if (t.norm.includes(term) || t.loose.includes(term)) return true;
			}
			return compiled.scope === "all" && (idNorm.includes(term) || (Boolean(seqHash) && seqHash.includes(term)));
		};
		if (terms.every(termMatched)) {
			let hitHeader: PreparedHeaderCandidate | undefined;
			for (const h of headers) {
				if (h.norm.includes(longestTerm) || h.loose.includes(longestTerm)) {
					hitHeader = h;
					break;
				}
			}
			if (hitHeader) {
				return {
					tier: 3,
					inTranscript: false,
					source: hitHeader.source,
					snippet: clipSearchSnippet(hitHeader.display, longestTerm),
				};
			}
			let hitTranscript: PreparedTranscriptCandidate | undefined;
			for (const t of transcript) {
				if (t.norm.includes(longestTerm) || t.loose.includes(longestTerm)) {
					hitTranscript = t;
					break;
				}
			}
			if (hitTranscript) {
				return {
					tier: 3,
					inTranscript: true,
					source: hitTranscript.source,
					snippet: clipSearchSnippet(hitTranscript.display, longestTerm),
					messageNumber: hitTranscript.messageNumber,
					messageTotal: hitTranscript.messageTotal,
				};
			}
			const firstHeader = headers[0];
			if (firstHeader) {
				return {
					tier: 3,
					inTranscript: false,
					source: firstHeader.source,
					snippet: clipSearchSnippet(firstHeader.display, longestTerm),
				};
			}
			const firstTranscript = transcript[0];
			return {
				tier: 3,
				inTranscript: Boolean(firstTranscript),
				source: firstTranscript?.source,
				snippet: firstTranscript ? clipSearchSnippet(firstTranscript.display, longestTerm) : undefined,
				messageNumber: firstTranscript?.messageNumber,
				messageTotal: firstTranscript?.messageTotal,
			};
		}
	}

	// Tier 4: shortcut / acronym / word-prefix / tight fuzzy match (e.g. "nm" -> "nakata mobile").
	if (qWords.length > 0) {
		for (const h of headers) {
			if (matchesShortcutWords(getCandidateWords(h), qWords)) {
				return {
					tier: 4,
					inTranscript: false,
					source: h.source,
					snippet: clipSearchSnippet(h.display, q),
				};
			}
		}
		for (const t of transcript) {
			if (matchesShortcutWords(getCandidateWords(t), qWords)) {
				return {
					tier: 4,
					inTranscript: true,
					source: t.source,
					snippet: clipSearchSnippet(t.display, q),
					messageNumber: t.messageNumber,
					messageTotal: t.messageTotal,
				};
			}
		}
	}

	return null;
}

/** Match a single session against a query string (sentence, phrase, keywords, shortcut/acronym, id, or #seq). */
export function matchSessionQuery(
	item: SearchableSessionItem,
	rawQuery: string,
): SessionSearchMatch | null {
	const normalized = normalizeSessionSearchText(rawQuery);
	if (!normalized) return { tier: 0, inTranscript: false };
	return matchPreparedSession(getPreparedSession(item), compileSessionQuery(normalized));
}

/** Filter and rank a session list by query, preserving recency order inside each match tier. */
export function matchedSessionItems<T extends SearchableSessionItem>(
	sessions: readonly T[],
	rawQuery: string,
): MatchedSessionItem<T>[] {
	const q = normalizeSessionSearchText(rawQuery);
	if (!q) {
		return sessions.map((item) => ({
			item,
			match: { tier: 0, inTranscript: false },
		}));
	}
	const compiled = compileSessionQuery(q);
	const hits: Array<{ matched: MatchedSessionItem<T>; originalIndex: number }> = [];
	for (let i = 0; i < sessions.length; i++) {
		const item = sessions[i]!;
		const match = matchPreparedSession(getPreparedSession(item), compiled);
		if (match) hits.push({ matched: { item, match }, originalIndex: i });
	}
	hits.sort((a, b) => (a.matched.match.tier - b.matched.match.tier) || (a.originalIndex - b.originalIndex));
	return hits.map((h) => h.matched);
}

export function matchedSessionPanelItems(
	p: Pick<SessionPanelView, "sessions" | "filter">,
): MatchedSessionItem<SessionPanelView["sessions"][number]>[] {
	return matchedSessionItems(p.sessions, p.filter);
}

export function filteredSessionPanelItems(
	p: Pick<SessionPanelView, "sessions" | "filter">,
): SessionPanelView["sessions"] {
	return matchedSessionPanelItems(p).map((m) => m.item);
}

export function selectedSessionPanelItem(
	p: Pick<SessionPanelView, "sessions" | "filter" | "index">,
): SessionPanelView["sessions"][number] | undefined {
	const visible = filteredSessionPanelItems(p);
	const safeIndex = Math.min(Math.max(0, p.index), Math.max(0, visible.length - 1));
	return visible[safeIndex];
}

export function activeSessionPickerTab(
	p: Pick<SessionPickerView, "tab">,
): SessionPickerTab {
	return p.tab ?? "local";
}

export function availableSessionPickerTabs(
	p: Pick<SessionPickerView, "sessions" | "allSessions" | "externalSessions" | "tab">,
): SessionPickerTab[] {
	const tabs: SessionPickerTab[] = ["local"];
	if ((p.allSessions && p.allSessions.length > 0) || p.tab === "all") tabs.push("all");
	if ((p.externalSessions && p.externalSessions.length > 0) || p.tab === "external") tabs.push("external");
	return tabs;
}

export function activeSessionPickerList(
	p: Pick<SessionPickerView, "sessions" | "allSessions" | "externalSessions" | "tab">,
): SessionPickerRow[] {
	const tab = activeSessionPickerTab(p);
	if (tab === "all") return p.allSessions ?? [];
	if (tab === "external") return p.externalSessions ?? [];
	return p.sessions;
}

export function matchedSessionPickerItems(
	p: Pick<SessionPickerView, "sessions" | "allSessions" | "externalSessions" | "tab" | "query">,
): MatchedSessionItem<SessionPickerRow>[] {
	return matchedSessionItems(activeSessionPickerList(p), p.query ?? "");
}

export function filteredSessionPickerItems(
	p: Pick<SessionPickerView, "sessions" | "allSessions" | "externalSessions" | "tab" | "query">,
): SessionPickerRow[] {
	return matchedSessionPickerItems(p).map((m) => m.item);
}

export function selectedSessionPickerItem(
	p: Pick<SessionPickerView, "sessions" | "allSessions" | "externalSessions" | "tab" | "query" | "selected">,
): SessionPickerRow | undefined {
	const visible = filteredSessionPickerItems(p);
	const safeIndex = Math.min(Math.max(0, p.selected), Math.max(0, visible.length - 1));
	return visible[safeIndex];
}

export function sessionPickerPageSize(p: Pick<SessionPickerView, "pageSize" | "rows">): number {
	if (p.pageSize && p.pageSize >= 3) return p.pageSize;
	return Math.max(5, Math.min(12, (p.rows ?? 24) - 12));
}

export function sessionPickerPageInfo(
	p: Pick<SessionPickerView, "selected" | "pageSize" | "rows">,
	totalItems: number,
): { pageSize: number; safeSelected: number; page: number; totalPages: number; start: number; end: number } {
	const pageSize = sessionPickerPageSize(p);
	if (totalItems <= 0) {
		return { pageSize, safeSelected: 0, page: 0, totalPages: 1, start: 0, end: 0 };
	}
	const safeSelected = Math.min(Math.max(0, p.selected), totalItems - 1);
	const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
	const page = Math.floor(safeSelected / pageSize);
	const start = page * pageSize;
	const end = Math.min(totalItems, start + pageSize);
	return { pageSize, safeSelected, page, totalPages, start, end };
}

export interface SessionPickerKeyResult {
	close?: boolean;
	confirmDelete?: { id: string; cwd?: string };
	confirmImport?: { source: "claude" | "codex" | "hermes"; id: string };
	tabChanged?: boolean;
}

/**
 * Pure key handler for the interactive agy-style resume SessionPicker.
 * Handles direct typing search, ←/→ paging, Tab switching, F2/Ctrl+E inline rename,
 * F4/Ctrl+D inline delete confirmation, and External import confirmation.
 */
export function handleSessionPickerKey(p: SessionPickerView, key: string): SessionPickerKeyResult {
	p.statusNote = undefined;

	// 1. Inline rename mode (F2 / Ctrl+E)
	if (p.renaming) {
		if (key === "\x1b") {
			p.renaming = null;
			return {};
		}
		if (key === "\x7f" || key === "\b") {
			const chars = Array.from(p.renaming.draft);
			chars.pop();
			p.renaming.draft = chars.join("");
			return {};
		}
		if (key === "\x15") {
			p.renaming.draft = "";
			return {};
		}
		if (/^[^\x00-\x1f\x7f]+$/u.test(key) && p.renaming.draft.length < 80) {
			p.renaming.draft = (p.renaming.draft + key).slice(0, 80);
		}
		return {};
	}

	// 2. Inline delete confirmation ([Delete? (y/n)])
	if (p.confirmDelete) {
		if (key === "y" || key === "Y") {
			const target = { id: p.confirmDelete.id, cwd: p.confirmDelete.cwd };
			p.confirmDelete = null;
			return { confirmDelete: target };
		}
		p.confirmDelete = null;
		return {};
	}

	// 3. Inline external import confirmation ([Import this conversation? (y/n)])
	if (p.confirmImport) {
		if (key === "y" || key === "Y") {
			const target = { source: p.confirmImport.source, id: p.confirmImport.id };
			p.confirmImport = null;
			return { confirmImport: target };
		}
		p.confirmImport = null;
		return {};
	}

	const filtered = filteredSessionPickerItems(p);
	const filteredCount = filtered.length;
	const clampSelected = (next: number): number =>
		filteredCount === 0 ? 0 : Math.max(0, Math.min(filteredCount - 1, next));
	const query = p.query ?? "";
	const pageSize = sessionPickerPageSize(p);

	if (key === "\x1b") {
		if (query.length > 0) {
			p.query = "";
			p.selected = 0;
			return {};
		}
		return { close: true };
	}

	// F2 or Ctrl+E: inline rename (local & other-workspace Nakata sessions)
	if (key === "\x1bOQ" || key === "\x05") {
		const sel = selectedSessionPickerItem(p);
		if (sel && (sel.source ?? "local") === "local") {
			p.renaming = { id: sel.id, cwd: sel.cwd, draft: sel.title ?? sel.label };
		}
		return {};
	}

	// F4 or Ctrl+D: inline delete confirmation (local & other-workspace Nakata sessions)
	if (key === "\x1bOS" || key === "\x04") {
		const sel = selectedSessionPickerItem(p);
		if (sel && (sel.source ?? "local") === "local") {
			p.confirmDelete = { id: sel.id, cwd: sel.cwd, label: sel.title ?? sel.label };
		}
		return {};
	}

	// Tab / Shift+Tab: switch tabs (This dir -> Other workspaces -> External)
	if (key === "\t" || key === "\x1b[Z") {
		const tabs = availableSessionPickerTabs(p);
		if (tabs.length > 1) {
			const cur = activeSessionPickerTab(p);
			const idx = Math.max(0, tabs.indexOf(cur));
			const next = key === "\x1b[Z"
				? tabs[(idx - 1 + tabs.length) % tabs.length]!
				: tabs[(idx + 1) % tabs.length]!;
			p.tab = next;
			p.selected = 0;
			return { tabChanged: true };
		}
		return {};
	}

	if (key === "\x1b[A") {
		p.selected = clampSelected(p.selected - 1);
		return {};
	}
	if (key === "\x1b[B") {
		p.selected = clampSelected(p.selected + 1);
		return {};
	}
	// ←/→ and PgUp/PgDn page backward and forward through conversation pages (agy parity)
	if (key === "\x1b[D" || key === "\x1b[5~") {
		p.selected = clampSelected(p.selected - pageSize);
		return {};
	}
	if (key === "\x1b[C" || key === "\x1b[6~") {
		p.selected = clampSelected(p.selected + pageSize);
		return {};
	}
	if (key === "\x1b[H") {
		p.selected = 0;
		return {};
	}
	if (key === "\x1b[F") {
		p.selected = clampSelected(filteredCount - 1);
		return {};
	}
	if (key === "\x1b[3~") {
		return {};
	}
	if (key === "\x7f" || key === "\b") {
		const chars = Array.from(query);
		chars.pop();
		p.query = chars.join("");
		p.selected = 0;
		return {};
	}
	if (key === "\x15") {
		p.query = "";
		p.selected = 0;
		return {};
	}
	if (/^[^\x00-\x1f\x7f]+$/u.test(key) && query.length < 256) {
		p.query = (query + key).slice(0, 256);
		p.selected = 0;
	}
	return {};
}
