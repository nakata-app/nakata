// Pure session-list logic: group persisted sessions into Pinned / Today /
// Yesterday / This week / Older buckets, format relative timestamps, and
// parse a session jsonl transcript into display entries. DOM-free so it is
// unit-testable in Node like the other frontend modules.

import { currentLanguage, t } from "./i18n.js";

const DAY_MS = 86_400_000;

/** Human relative age: "just now", "5m ago", "3h ago", "2d ago", else a date. */
export function relativeTime(ms, now = Date.now()) {
	if (!Number.isFinite(ms) || ms <= 0) return "—";
	const diff = now - ms;
	if (diff < 60_000) return t("just now");
	if (diff < 3_600_000) return t("{n}m ago", { n: Math.floor(diff / 60_000) });
	if (diff < DAY_MS) return t("{n}h ago", { n: Math.floor(diff / 3_600_000) });
	if (diff < 7 * DAY_MS) return t("{n}d ago", { n: Math.floor(diff / DAY_MS) });
	const d = new Date(ms);
	return d.toLocaleDateString(currentLanguage() === "tr" ? "tr-TR" : undefined, { month: "short", day: "numeric" });
}

/**
 * Bucket sessions into pinned / today / yesterday / week / older, applying the
 * optional search filter first. Pinned ids leave their date bucket. Input
 * order is preserved within each bucket (the CLI lists newest first).
 */
export function groupSessions(
	sessions,
	{ now = Date.now(), pinned = [], filter = "" } = {},
) {
	const q = filter.trim().toLowerCase();
	const groups = { pinned: [], today: [], yesterday: [], week: [], older: [] };
	const d = new Date(now);
	const startToday = new Date(
		d.getFullYear(),
		d.getMonth(),
		d.getDate(),
	).getTime();
	const startYesterday = startToday - DAY_MS;
	const startWeek = startToday - 7 * DAY_MS;
	for (const session of sessions) {
		if (q) {
			const haystack = `${session.firstUserLine ?? ""} ${session.id}`.toLowerCase();
			if (!haystack.includes(q)) continue;
		}
		const when = session.mtimeMs ?? 0;
		const key = pinned.includes(session.id)
			? "pinned"
			: when >= startToday
				? "today"
				: when >= startYesterday
					? "yesterday"
					: when >= startWeek
						? "week"
						: "older";
		groups[key].push(session);
	}
	return groups;
}

export function groupSignatureSessions(sessions, options = {}) {
	const groups = groupSessions(sessions, options);
	const active = options.activeId
		? Object.values(groups).flat().find((session) => session.id === options.activeId)
		: null;
	if (active) {
		for (const key of Object.keys(groups)) {
			groups[key] = groups[key].filter((session) => session.id !== options.activeId);
		}
	}
	return { active: active ? [active] : [], ...groups };
}

/**
 * Parse a session jsonl transcript into display entries. Lines are JSON
 * messages ({ type, content, toolName, ... }); unparseable lines become a
 * plain "line" entry so nothing is silently dropped.
 */
/**
 * The CLI appends model-only context to the stored user turn
 * (`[compiled task context]`, `[dispatch hint]`, …). It is for the model, not
 * the person: cut it off before the turn is shown as a chat bubble.
 */
const INJECTED_MARKERS = ["\n\n[compiled task context]", "\n\n[dispatch hint]", "\n\n[hook context]"];
export function visibleUserText(text) {
	let out = String(text ?? "");
	for (const marker of INJECTED_MARKERS) {
		const at = out.indexOf(marker);
		if (at !== -1) out = out.slice(0, at);
	}
	return out.trimEnd();
}

/**
 * Parse a persisted .jsonl transcript into display entries. With
 * `{ withTools: true }` an assistant turn's tool calls are emitted as
 * `tool_call` entries ({id, name, input}) and tool results carry their call
 * id, tool name, raw result and error flag, so a resumed thread can rebuild
 * its step chains instead of losing every tool it ran.
 */
export function parseTranscript(text, options = {}) {
	const withTools = options.withTools === true;
	const entries = [];
	for (const raw of String(text ?? "").split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		let obj;
		try {
			obj = JSON.parse(line);
		} catch {
			entries.push({ role: "line", text: line });
			continue;
		}
		const role = obj.type ?? obj.role ?? "line";
		let content = obj.content ?? obj.text ?? "";
		if (withTools && role === "tool_result") {
			entries.push({
				role,
				id: obj.toolCallId ?? obj.tool_call_id ?? null,
				name: obj.toolName ?? obj.tool_name ?? "",
				result: typeof content === "string" ? content : JSON.stringify(content),
				isError: obj.isError === true || obj.is_error === true,
				text: typeof content === "string" ? content : "",
			});
			continue;
		}
		if (role === "tool_result") {
			const name = obj.toolName ?? obj.tool_name ?? "";
			content = name ? `[${name}] ${content}` : `[tool] ${content}`;
		}
		if (role === "user" && typeof content === "string") content = visibleUserText(content);
		if (typeof content === "string" && content.trim()) {
			entries.push({ role, text: content });
		}
		if (withTools && role === "assistant" && Array.isArray(obj.toolCalls)) {
			for (const call of obj.toolCalls) {
				if (!call || typeof call.name !== "string") continue;
				entries.push({ role: "tool_call", id: call.id ?? null, name: call.name, input: call.input ?? {}, text: "" });
			}
		}
	}
	return entries;
}

/**
 * A readable session/thread title from the first user line: file paths are
 * shown by their last segment, so sessions that each start with
 * "/Users/me/project/x.md …" stay distinguishable in a narrow sidebar.
 */
export function readableTitle(text) {
	const line = String(text ?? "").trim();
	return line
		.replace(/(?:~|\/)(?:[^\s"'`()]*\/)+([^\s"'`()/]+)/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}
