import type { LocalCommand } from "../types.ts";
import {
	listSessions,
	readSessionHistoryPage,
} from "../../session/store.ts";
import { loadSessionMeta } from "../../session/meta.ts";
import { readCheckpoint } from "../../orchestration/checkpoint.ts";

const PREVIEW_INJECTED_MARKERS = [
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

/** Turn a stored first-user-message line into a short, human-readable preview.
 *  Exported so the TUI resume picker renders the same parsed content instead of
 *  dumping the raw `{"type":"user","content":…}` JSON line. */
export function preview(firstUserLine: string | undefined): string {
	if (!firstUserLine) return "(empty)";
	// Backends differ: jsonl stores the raw user-message JSON line, sqlite
	// stores the bare content. Try to parse out .content; if it isn't JSON,
	// the value already IS the content (sqlite), so use it verbatim instead of
	// rendering "(unparseable)".
	let raw = firstUserLine;
	try {
		const obj = JSON.parse(firstUserLine) as { content?: unknown };
		if (typeof obj.content === "string") raw = obj.content;
	} catch {
		/* not JSON: treat firstUserLine as the content itself */
	}
	for (const marker of PREVIEW_INJECTED_MARKERS) {
		const at = raw.indexOf(marker);
		if (at !== -1) raw = raw.slice(0, at);
	}
	const c = raw.replace(/\s+/g, " ").trim();
	return c.length > 60 ? `${c.slice(0, 59)}…` : c || "(empty)";
}


function sessionStamp(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "--";
	const d = new Date(ms);
	const month = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	const hour = String(d.getHours()).padStart(2, "0");
	const minute = String(d.getMinutes()).padStart(2, "0");
	return `${month}-${day} ${hour}:${minute}`;
}

export function verifyResumeHistoryExpansion(
	id: string,
	cwd: string,
	home: string | undefined,
	pageSize: number,
): boolean {
	const initial = readSessionHistoryPage(id, cwd, home, pageSize);
	if (!initial.hasOlder || initial.messages.length === 0) return false;
	const older = readSessionHistoryPage(
		id,
		cwd,
		home,
		pageSize,
		initial.startIndex,
	);
	if (older.messages.length === 0) return false;
	const initialIds = new Set(
		initial.messages.map((message) => JSON.stringify(message)),
	);
	if (older.messages.some((message) => initialIds.has(JSON.stringify(message)))) return false;
	const combined = [...older.messages, ...initial.messages];
	for (let index = 1; index < combined.length; index += 1) {
		if (combined[index - 1]!.timestamp > combined[index]!.timestamp) return false;
	}
	return true;
}
export const resumeCommand: LocalCommand = {
	type: "local",
	name: "resume",
	description: "Open interactive conversation picker (search by title, sentence, keyword, #seq, or shortcut). Aliases: /switch, /conversation, /r.",
	async execute(_input, ctx) {
		const sessions = listSessions(ctx.cwd, undefined, { limit: 10 });
		if (sessions.length === 0) {
			return { content: "No previous sessions for this directory." };
		}
		const lines = ["Recent sessions (latest closed/seen first):"];
		for (const s of sessions) {
			const opened = sessionStamp(s.createdAt ?? s.mtimeMs);
			const closed = s.closedAt !== undefined
				? sessionStamp(s.closedAt)
				: `${sessionStamp(s.mtimeMs)}~`;
			const title = loadSessionMeta(ctx.cwd, s.id).title;
			const label = title ?? preview(s.firstUserLine);
			const seq = s.seq != null ? `#${s.seq}` : "  ?";
			// Show a checkpoint marker when the session was auto-resumed/stopped, so
			// the user can tell at a glance which session has pending work to continue.
			const cp = readCheckpoint(ctx.cwd, s.id);
			const cpMark = cp && cp.status !== "completed" ? `  [${cp.status}]` : "";
			lines.push(`  ${seq}  ${s.id.slice(0, 8)}  open ${opened}  close ${closed}  ${label}${cpMark}`);
		}
		lines.push(
			"",
			"~ = no graceful close recorded; showing last activity (crash/power-off fallback).",
			"Run /resume <number> or /resume <id> to load a session and continue it.",
			"Example: /resume 42  ─ loads session #42",
		);
		return { content: lines.join("\n") };
	},
};
