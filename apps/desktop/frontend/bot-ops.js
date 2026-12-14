// Pure rules for the Bots page's "works on its own" parts: plans (cron),
// run history and the approval queue. DOM-free so they are unit-tested;
// bot-ops-ui.js renders them.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const FIELDS = [["minute", 0, 59], ["hour", 0, 23], ["day", 1, 31], ["month", 1, 12], ["weekday", 0, 7]];
const pad = (n) => String(n).padStart(2, "0");

/** Same grammar as src/bots/cron.ts: *, lists, ranges, steps. Null when valid. */
export function cronProblem(expr) {
	const parts = String(expr ?? "").trim().split(/\s+/);
	if (parts.length !== 5) return "5 fields: minute hour day month weekday";
	for (let i = 0; i < 5; i++) {
		const [name, min, max] = FIELDS[i];
		for (const part of parts[i].split(",")) {
			const m = part.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
			if (!m) return `bad ${name}: ${part}`;
			const lo = m[1] === "*" ? min : Number(m[2]);
			const hi = m[1] === "*" ? max : m[3] !== undefined ? Number(m[3]) : m[4] ? max : lo;
			if ((m[4] && Number(m[4]) < 1) || lo < min || hi > max || lo > hi) return `bad ${name}: ${part}`;
		}
	}
	return null;
}

/** "daily 09:00", "weekdays 08:30", "every 15 min"; the raw expression otherwise. */
export function describeCron(expr) {
	const parts = String(expr ?? "").trim().split(/\s+/);
	if (parts.length !== 5 || cronProblem(expr)) return String(expr ?? "");
	const [min, hour, dom, month, dow] = parts;
	const step = min.match(/^\*\/(\d+)$/);
	if (step && hour === "*" && dom === "*" && month === "*" && dow === "*") return `every ${step[1]} min`;
	if (/^\d+$/.test(min) && hour === "*" && dom === "*" && month === "*" && dow === "*") return `hourly at :${pad(min)}`;
	if (!/^\d+$/.test(min) || !/^\d+$/.test(hour) || month !== "*") return expr;
	const at = `${pad(hour)}:${pad(min)}`;
	if (dom === "*" && dow === "*") return `daily ${at}`;
	if (dom === "*" && dow === "1-5") return `weekdays ${at}`;
	if (dom === "*" && /^[0-7](,[0-7])*$/.test(dow)) return `${dow.split(",").map((d) => DAYS[Number(d) % 7]).join(", ")} ${at}`;
	if (/^\d+$/.test(dom) && dow === "*") return `monthly on day ${dom} ${at}`;
	return expr;
}

export const CRON_PRESETS = [
	{ label: "Every morning 09:00", cron: "0 9 * * *" },
	{ label: "Weekdays 08:30", cron: "30 8 * * 1-5" },
	{ label: "Every hour", cron: "0 * * * *" },
	{ label: "Every 15 minutes", cron: "*/15 * * * *" },
	{ label: "Mondays 10:00", cron: "0 10 * * 1" },
];

/**
 * Editor rows → the CLI's routines. Returns { routines } or { error }.
 * Ids are kept when present and made unique from the task otherwise.
 */
export function routinesFromRows(rows) {
	const routines = [];
	const ids = new Set();
	for (const [i, row] of rows.entries()) {
		const cron = String(row.cron ?? "").trim();
		const task = String(row.task ?? "").trim();
		if (!cron && !task) continue;
		if (!task) return { error: `Routine ${i + 1}: what should it do?` };
		const problem = cronProblem(cron);
		if (problem) return { error: `Routine ${i + 1}: ${problem}` };
		let id = String(row.id ?? "").trim() || task.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "routine";
		for (let n = 2; ids.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
		ids.add(id);
		routines.push({ id, cron, task, catchup: row.catchup === "skip" ? "skip" : "once", enabled: row.enabled !== false });
	}
	return { routines };
}

export const RUN_STATUS = {
	running: { icon: "◌", label: "Running", tone: "live" },
	ok: { icon: "✓", label: "Done", tone: "ok" },
	error: { icon: "✕", label: "Failed", tone: "bad" },
	timeout: { icon: "⏱", label: "Timed out", tone: "bad" },
	cancelled: { icon: "■", label: "Stopped", tone: "muted" },
	missed: { icon: "↷", label: "Missed", tone: "warn" },
	skipped: { icon: "↷", label: "Skipped", tone: "warn" },
};

export const TRIGGER_LABEL = {
	manual: "by you",
	desktop: "by you",
	schedule: "on schedule",
	catchup: "catch-up",
	inbox: "from a message",
	bot: "hand-off",
};

export function runStatus(run) {
	return RUN_STATUS[run?.status] ?? { icon: "?", label: String(run?.status ?? "unknown"), tone: "muted" };
}

export function formatDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m ${pad(s % 60)}s` : `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

export function relativeTime(iso, now = Date.now()) {
	const t = Date.parse(iso ?? "");
	if (!Number.isFinite(t)) return "";
	const d = Math.round((now - t) / 1000);
	if (d < 0) {
		const ahead = -d;
		if (ahead < 3600) return `in ${Math.max(1, Math.round(ahead / 60))} min`;
		if (ahead < 86400) return `in ${Math.round(ahead / 3600)} h`;
		return `in ${Math.round(ahead / 86400)} d`;
	}
	if (d < 45) return "just now";
	if (d < 3600) return `${Math.round(d / 60)} min ago`;
	if (d < 86400) return `${Math.round(d / 3600)} h ago`;
	return `${Math.round(d / 86400)} d ago`;
}

/** One line for a history row: status, who started it, size, outcome. */
export function runLine(run, now = Date.now()) {
	const status = runStatus(run);
	const parts = [relativeTime(run.startedAt, now), TRIGGER_LABEL[run.trigger] ?? run.trigger];
	if (run.routine) parts.push(run.routine);
	if (run.tools?.length) parts.push(`${run.tools.length} tool${run.tools.length === 1 ? "" : "s"}`);
	if (run.durationMs) parts.push(formatDuration(run.durationMs));
	const outcome = String(run.result || run.error || "").replace(/\s+/g, " ").trim();
	return { status, meta: parts.filter(Boolean).join(" · "), outcome: outcome.slice(0, 160) };
}

/** Files a run read and wrote, writes first, as display rows. */
export function fileRows(run, cwd = run?.cwd ?? "") {
	const base = cwd ? `${cwd.replace(/\/+$/, "")}/` : "";
	return [...(run?.files ?? [])]
		.sort((a, b) => (a.mode === b.mode ? 0 : a.mode === "write" ? -1 : 1))
		.map((f) => ({ mode: f.mode, path: base && f.path.startsWith(base) ? f.path.slice(base.length) : f.path }));
}

/** A stopped autonomous run becomes a reviewable draft, never an auto-resumed action.
 * The bot's original CLI session is independent of interactive chat; carrying
 * notes and the original working directory is the safe, honest hand-off.
 */
export function botHandoffDraft(bot, run, events = []) {
	const clip = (value, max) => String(value ?? "").trim().slice(0, max);
	const botName = clip(bot?.name, 80) || "Bot";
	const runId = clip(run?.id, 100) || "unknown";
	const originalTask = clip(run?.message, 1200);
	const output = clip(run?.result || run?.error || liveText(events), 3000);
	const files = fileRows(run).slice(0, 16).map((f) => `- ${f.mode}: ${clip(f.path, 240)}`);
	const steps = (run?.tools ?? []).slice(-12).map((tool) =>
		`- ${clip(tool.name, 100)}: ${clip(tool.summary || tool.error, 200)}`);
	return [
		`Continue the interrupted work from bot ${botName} (run ${runId}).`,
		"The autonomous process was stopped. This is a NEW chat session, not a resumed execution. First inspect the current files and verify what is already complete; do not repeat writes or external side effects blindly. Ask before any consequential action.",
		originalTask ? `Original task:\n${originalTask}` : "",
		run?.cwd ? `Original working folder:\n${clip(run.cwd, 500)}` : "",
		output ? `Last reported output:\n${output}` : "",
		steps.length ? `Recent steps:\n${steps.join("\n")}` : "",
		files.length ? `Files accessed:\n${files.join("\n")}` : "",
	].filter(Boolean).join("\n\n").slice(0, 8000);
}


export function nextRun(overview) {
	const times = (overview?.next ?? []).map((n) => n.next).filter(Boolean).sort();
	return times[0] ?? null;
}

/** Badge text for the Bots button: pending approvals, capped. */
export function approvalBadge(count) {
	return count > 0 ? (count > 9 ? "9+" : String(count)) : "";
}

/** Live view: the latest assistant text from raw events (after the last tool call). */
export function liveText(events) {
	let text = "";
	for (const e of events ?? []) {
		if (e?.type === "tool_call") text = "";
		else if (e?.type === "text") text += String(e.content ?? "");
	}
	return text.replace(/\s*\bDONE\s*$/, "").trim();
}

/** Board rows newest first: who handed what to whom and where it stands. */
export function boardRows(messages, now = Date.now(), limit = 15) {
	return [...(messages ?? [])]
		.sort((a, b) => String(b.at).localeCompare(String(a.at)))
		.slice(0, limit)
		.map((m) => ({
			id: m.id,
			route: `${m.from} → ${m.to}`,
			kind: m.kind,
			status: m.kind === "task" ? (m.status ?? "queued") : "",
			when: relativeTime(m.at, now),
			text: String(m.text ?? "").replace(/\s+/g, " ").trim().slice(0, 140),
		}));
}
