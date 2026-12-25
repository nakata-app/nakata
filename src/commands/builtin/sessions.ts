// /sessions — list recent sessions for the current or a specified project.
//
// Display a compact table of last N sessions: date, age, first user message
// snippet, and session id. Without arguments defaults to the current cwd;
// pass a project path as the first argument to list another project's sessions.

import {
	deleteSession,
	listSessions,
	readSessionAsync,
	readSessionHistoryPage,
	setSessionArchived,
} from "../../session/store.ts";
import type { LocalCommand } from "../types.ts";

/** Number of sessions to show by default. */
const DEFAULT_LIMIT = 10;

export function resumeHistoryExpansionStatus(
	id: string,
	cwd: string,
	home: string | undefined,
	pageSize: number,
): string {
	const initial = readSessionHistoryPage(id, cwd, home, pageSize);
	if (!initial.hasOlder) return "No older session history is available.";
	const older = readSessionHistoryPage(id, cwd, home, pageSize, initial.startIndex);
	const initialIds = new Set(
		initial.messages.map((message) => JSON.stringify(message)),
	);
	const duplicate = older.messages.some((message) => initialIds.has(JSON.stringify(message)));
	return duplicate
		? "Older session history expansion would duplicate messages."
		: `Older session history available: ${older.messages.length} message(s) before the initial tail.`;
}

function relativeTime(ms: number): string {
	const diff = Date.now() - ms;
	const sec = Math.floor(diff / 1000);
	if (sec < 60) return `${sec}s ago`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m ago`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr}h ago`;
	const day = Math.floor(hr / 24);
	if (day < 30) return `${day}d ago`;
	return `${Math.floor(day / 30)}mo ago`;
}

function formatDate(ms: number): string {
	const d = new Date(ms);
	const month = (d.getMonth() + 1).toString().padStart(2, "0");
	const day = d.getDate().toString().padStart(2, "0");
	const hours = d.getHours().toString().padStart(2, "0");
	const mins = d.getMinutes().toString().padStart(2, "0");
	return `${month}-${day} ${hours}:${mins}`;
}

function extractSummary(rawJson: string | undefined): string {
	if (!rawJson) return "";
	try {
		const obj = JSON.parse(rawJson);
		let text = "";
		// user messages can have content as string or array of blocks
		if (typeof obj.content === "string") {
			text = obj.content;
		} else if (Array.isArray(obj.content)) {
			text = obj.content
				.map((b: { text?: string; type?: string }) => b.text ?? "")
				.filter(Boolean)
				.join(" ");
		}
		// First line only, trimmed to fit
		const firstLine = text.split("\n")[0]?.trim() ?? "";
		return firstLine.length > 72 ? firstLine.slice(0, 69) + "..." : firstLine;
	} catch {
		return "";
	}
}

/**
 * /sessions search <query> [<path>] [--limit N] — keyword search across session
 * transcripts (the session_search equivalent). Scans each session's
 * persisted messages, matching the query as a case-insensitive substring.
 * Results are ranked by recency and capped by --limit (default 10).
 */
async function executeSearch(
	args: string[],
	ctx: { cwd: string; sessionId: string },
): Promise<{ content: string; isError?: boolean }> {
	const idx = args.findIndex((a) => a.toLowerCase() === "search");
	const rest = args.slice(idx + 1);

	// Parse --limit N
	let limit = DEFAULT_LIMIT;
	const limIdx = rest.findIndex((a) => a === "--limit");
	if (limIdx !== -1) {
		const n = parseInt(rest[limIdx + 1], 10);
		if (Number.isFinite(n) && n > 0) limit = n;
	}
	// Remove the --limit tokens from consideration.
	const filtered = rest.filter((_, i) => i !== limIdx && (limIdx === -1 || i !== limIdx + 1));
	const query = filtered[0];
	if (!query) {
		return {
			content:
				"Usage: /sessions search <query> [<path>] [--limit N]\n  Searches session transcripts for a case-insensitive keyword match.",
			isError: true,
		};
	}
	// Optional trailing path argument (a dir that contains sessions).
	const tail = filtered.slice(1);
	const cwd = tail.length > 0 ? tail[tail.length - 1] : ctx.cwd;

	const q = query.toLowerCase();
	const entries = listSessions(cwd, undefined, { includeFirstUserLine: false });
	const results: { id: string; when: number; who: string; snippet: string }[] = [];

	// Scan at most 40 recent sessions to bound the read cost on an 8GB machine.
	const MAX_SCAN = 40;
	for (const e of entries.slice(0, MAX_SCAN)) {
		let msgs: import("../../session/types.ts").PersistedMessage[];
		try {
			msgs = await readSessionAsync(e.id, cwd);
		} catch {
			continue;
		}
		for (const m of msgs) {
			if (m.type === "tool_result" || m.type === "system") continue;
			const text = String(m.content ?? "");
			if (!text.toLowerCase().includes(q)) continue;
			const when = e.mtimeMs;
			// Snip around the first match.
			const lc = text.toLowerCase();
			const at = lc.indexOf(q);
			const start = Math.max(0, at - 60);
			const snippet =
				(at === -1 ? text : text.slice(start, at + q.length + 60)).replace(
					/\s+/g,
					" ",
				).trim() || "(match)";
			results.push({
				id: e.id,
				when,
				who: m.type === "user" ? "you" : "assistant",
				snippet,
			});
			break; // one match per message, first message per session is enough
		}
	}

	if (results.length === 0) {
		const scanned = Math.min(entries.length, MAX_SCAN);
		const hint = entries.length > MAX_SCAN
			? `  (only scanned ${scanned} of ${entries.length} sessions — try a narrower query or --limit)`
			: "";
		return {
			content: `No sessions matched "${query}" in ${cwd} (scanned ${scanned} recent sessions).${hint}`,
		};
	}

	results.sort((a, b) => b.when - a.when);
	const lines = [
		`Session search: "${query}" — ${results.length} match(es) in ${cwd}`,
		"",
	];
	for (const r of results.slice(0, limit)) {
		const age = relativeTime(r.when);
		const id = r.id.slice(0, 8);
		lines.push(`  [${r.who}] ${age}  id:${id}`);
		lines.push(`    ${r.snippet}`);
	}
	if (results.length > limit) {
		lines.push("");
		lines.push(`… and ${results.length - limit} more (use --limit N to raise the cap).`);
	}
	return { content: lines.join("\n") };
}

export const sessionsCommand: LocalCommand = {
	type: "local",
	name: "sessions",
	description:
		"List recent sessions, or search transcripts: /sessions | /sessions <path> | /sessions search <query> [<path>] [--limit N]",
	async execute(input, ctx) {
		// /sessions history <id> — explicit older-history expansion path.
		if (input.args[0]?.toLowerCase() === "history") {
			const id = input.args[1]?.trim();
			if (!id) {
				return {
					content: "Usage: /sessions history <session-id> [--page-size N] [--before-index N]",
					isError: true,
				};
			}
			const pageSizeIndex = input.args.findIndex((arg) => arg === "--page-size");
			const beforeIndexIndex = input.args.findIndex((arg) => arg === "--before-index");
			const pageSize = Number(pageSizeIndex >= 0 ? input.args[pageSizeIndex + 1] : 50);
			const beforeIndex = Number(
				beforeIndexIndex >= 0
					? input.args[beforeIndexIndex + 1]
					: Number.POSITIVE_INFINITY,
			);
			if (!Number.isFinite(pageSize) || pageSize <= 0 || (beforeIndexIndex >= 0 && !Number.isFinite(beforeIndex))) {
				return { content: "History page bounds must be positive numbers.", isError: true };
			}
			const page = readSessionHistoryPage(id, ctx.cwd, undefined, pageSize, beforeIndex);
			return {
				content: JSON.stringify({
					messages: page.messages,
					hasOlder: page.hasOlder,
					startIndex: page.startIndex,
				}),
			};
		}

		// /sessions archive|restore <id> — reversible session lifecycle state.
		if (input.args[0]?.toLowerCase() === "archive" || input.args[0]?.toLowerCase() === "restore") {
			const archived = input.args[0]?.toLowerCase() === "archive";
			const id = input.args[1]?.trim();
			if (!id) return { content: `Usage: /sessions ${archived ? "archive" : "restore"} <session-id>`, isError: true };
			const cwd = input.args[2]?.trim() || ctx.cwd;
			const changed = setSessionArchived(id, cwd, archived);
			return changed
				? { content: `${archived ? "Archived" : "Restored"} session ${id.slice(0, 8)}.` }
				: { content: `No session found with id ${id.slice(0, 8)} in ${cwd}.`, isError: true };
		}

		// /sessions delete <id> — permanently remove one session from the store.
		if (input.args[0]?.toLowerCase() === "delete") {
			const id = input.args[1]?.trim();
			if (!id) {
				return {
					content: "Usage: /sessions delete <session-id>",
					isError: true,
				};
			}
			const cwd = input.args[2]?.trim() || ctx.cwd;
			const removed = deleteSession(id, cwd);
			return removed
				? { content: `Deleted session ${id.slice(0, 8)}.` }
				: {
						content: `No session found with id ${id.slice(0, 8)} in ${cwd}.`,
						isError: true,
					};
		}

		// /sessions search <query> — full-text-ish search across session transcripts.
		const searchIdx = input.args.findIndex((a) => a.toLowerCase() === "search");
		if (searchIdx !== -1) {
			return await executeSearch(input.args, ctx);
		}

		// /sessions --json — machine-readable session list for the desktop app.
		// One JSON array per session: id, path, mtimeMs, firstUserLine, seq,
		// closedAt. Never runs the model; pure local read of the store. The
		// optional first positional arg is still a project path, so the flag is
		// stripped before resolving cwd.
		if (input.args.includes("--json")) {
			const positional = input.args.filter((a) => a !== "--json");
			const cwd = positional[0]?.trim() || ctx.cwd;
			const all = listSessions(cwd, undefined, { includeArchived: true });
			return {
				content: JSON.stringify(
					all.map((entry) => ({
						id: entry.id,
						path: entry.path,
						mtimeMs: entry.mtimeMs,
						createdAt: entry.createdAt ?? null,
						// Same display summary the human table uses, so the desktop
						// shows exactly what a user would see in the terminal.
						firstUserLine: extractSummary(entry.firstUserLine),
						seq: entry.seq ?? null,
						closedAt: entry.closedAt ?? null,
						archivedAt: entry.archivedAt ?? null,
					})),
				),
			};
		}

		const cwd = input.args[0]?.trim() || ctx.cwd;
		const entries = listSessions(cwd);
		const limit = DEFAULT_LIMIT;
		const rows = entries.slice(0, limit);

		if (rows.length === 0) {
			return { content: `No sessions found for: ${cwd}` };
		}

		const lines: string[] = [];
		lines.push(`Recent sessions for: ${cwd}`);
		lines.push("");

		// Header
		lines.push("  #   Opened       Closed/seen  Age    Summary");
		lines.push(
			"  ─── ─────────── ───────────  ────   ─────────────────────────────────",
		);

		// Recently closed sessions get a spinner marker so the user can spot them.
		const now = Date.now();
		const RECENT_CLOSED_MS = 10 * 60 * 1000; // 10 minutes

		for (let i = 0; i < rows.length; i++) {
			const r = rows[i];
			const seq = r.seq != null ? `#${r.seq}`.padEnd(4) : "  ? ";
			// True close time wins. If the process died before graceful teardown,
			// last activity is the best bounded fallback and is marked with ~.
			const displayMs = r.closedAt ?? r.mtimeMs;
			const opened = formatDate(r.createdAt ?? r.mtimeMs);
			const closed = `${formatDate(displayMs)}${r.closedAt == null ? "~" : " "}`;
			const age = relativeTime(displayMs).padStart(4);
			const summary = extractSummary(r.firstUserLine);
			const id = r.id.slice(0, 8);
			// Spinner for sessions closed within the last 10 minutes.
			const isRecentClosed =
				r.closedAt != null && now - r.closedAt < RECENT_CLOSED_MS;
			const marker = isRecentClosed ? " ⟳" : "";
			lines.push(`  ${seq} ${opened} ${closed} ${age}  ${summary}${marker}`);
			lines.push(`       ─ id:${id}`);
		}

		lines.push("");
		lines.push("~ = no graceful close recorded; last activity shown instead.");
		lines.push(`Showing ${rows.length} of ${entries.length} session(s).`);
		return { content: lines.join("\n") };
	},
};
