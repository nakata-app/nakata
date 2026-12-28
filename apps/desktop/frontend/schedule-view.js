import { currentLanguage, t } from "./i18n.js";
// Pure display rules for the Chat-mode "Scheduled" card. DOM-free so the
// rules are unit-tested; app.js renders the rows.

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function shortDate(ms) {
	const d = new Date(ms);
	if (currentLanguage() === "tr") return d.toLocaleDateString("tr-TR", { day: "numeric", month: "short" });
	return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/**
 * Where a task stands:
 * - "recurring": has a cron schedule
 * - "upcoming":  one-off still in the future
 * - "done":      one-off whose run happened (task.last after its time)
 * - "missed":    one-off whose time passed with no run on record
 */
export function scheduleState(task, now = Date.now()) {
	if (task?.schedule) return "recurring";
	const at = Date.parse(task?.at ?? "");
	if (!Number.isFinite(at)) return "upcoming";
	const lastAt = Date.parse(task?.last?.at ?? "");
	// A run within a minute before its slot still counts (clock skew, early fire).
	if (Number.isFinite(lastAt) && lastAt >= at - 60_000) return "done";
	return at <= now ? "missed" : "upcoming";
}

/** "Once 16 Oct 20:00", "Daily 09:00", "Weekdays 08:30", "Hourly at :15". */
export function formatSchedule(task, now = Date.now()) {
	const state = scheduleState(task, now);
	if (state === "done") {
		const when = shortDate(Date.parse(task.last.at));
		return task.last.ok === false ? t("Ran {when} · failed", { when }) : t("Ran {when} ✓", { when });
	}
	if (task?.at) {
		const at = Date.parse(task.at);
		const time = String(task.at).slice(11, 16);
		const label = Number.isFinite(at) ? `${shortDate(at)} ${time}` : String(task.at);
		return state === "missed" ? t("Missed ({label})", { label }) : t("Once {label}", { label });
	}
	const [minute = "", hour = "", dom = "", month = "", weekday = ""] = String(task?.schedule ?? "").trim().split(/\s+/);
	const pad = (v) => String(v).padStart(2, "0");
	const simple = (v) => /^\d+$/.test(v);
	if (simple(minute) && hour === "*" && dom === "*" && month === "*" && weekday === "*") return t("Hourly at :{m}", { m: pad(minute) });
	if (simple(minute) && simple(hour) && dom === "*" && month === "*") {
		const time = `${pad(hour)}:${pad(minute)}`;
		if (weekday === "*") return t("Daily {time}", { time });
		if (weekday === "1-5") return t("Weekdays {time}", { time });
		if (simple(weekday)) return `${t(WEEKDAY_NAMES[Number(weekday) % 7])} ${time}`;
	}
	return `Cron ${task?.schedule ?? ""}`.trim();
}

/** A one-off that ran or was missed is history: it can be removed, not cancelled. */
export function scheduleAction(task, now = Date.now()) {
	const state = scheduleState(task, now);
	return state === "done" || state === "missed" ? "Remove" : "Cancel";
}

function pad2(v) {
	return String(v).padStart(2, "0");
}

function formatCalendarEntry(entry) {
	const { hour: h, minute: m, weekday: w, day: d, month: mo } = entry ?? {};
	if (h !== undefined && m !== undefined) {
		const hhmm = `${pad2(h)}:${pad2(m)}`;
		if (mo !== undefined && d !== undefined) return t("{month}/{day} at {time}", { month: mo, day: d, time: hhmm });
		if (d !== undefined) return t("Day {day} at {time}", { day: d, time: hhmm });
		if (w !== undefined) return `${t(WEEKDAY_NAMES[w % 7] ?? String(w))} ${hhmm}`;
		return t("Daily {time}", { time: hhmm });
	}
	if (m !== undefined && h === undefined && w === undefined && d === undefined && mo === undefined) {
		return t("Hourly at :{m}", { m: pad2(m) });
	}
	if (h !== undefined && m === undefined) return t("Every minute of hour {hour}", { hour: pad2(h) });
	const parts = Object.entries(entry ?? {}).map(([key, value]) => `${key}=${value}`);
	return parts.length ? parts.join(" ") : "(schedule unparsed)";
}

/**
 * Display rules for a persistent CronCreate job (launchd/crontab), shaped as
 * { schedule: { kind: "interval" | "calendar" | "raw", ... } } by the Rust
 * cron_jobs command. Mirrors the CLI CronList wording.
 */
export function formatCronJob(job) {
	const schedule = job?.schedule;
	if (!schedule) return "Cron";
	if (schedule.kind === "interval") {
		const seconds = Number(schedule.seconds ?? 0);
		if (seconds > 0 && seconds % 3600 === 0) return t("Every {n}h", { n: seconds / 3600 });
		if (seconds > 0 && seconds % 60 === 0) return t("Every {n}m", { n: seconds / 60 });
		return t("Every {n}s", { n: seconds });
	}
	if (schedule.kind === "calendar") {
		const entries = Array.isArray(schedule.entries) ? schedule.entries : [];
		if (entries.length === 0) return "(schedule unparsed)";
		// Detect regular stepped minutes (e.g. */5 -> Minute: 0, 5, ..., 55).
		if (
			entries.length >= 2 &&
			entries.every((e) => Object.keys(e).length === 1 && e.minute !== undefined)
		) {
			const mins = entries.map((e) => e.minute).sort((a, b) => a - b);
			const step = mins[1] - mins[0];
			if (step > 0 && mins.every((v, i) => v === mins[0] + i * step) && mins[0] === 0 && 60 % step === 0) {
				return t("Every {n}m", { n: step });
			}
		}
		if (entries.length <= 3) return entries.map(formatCalendarEntry).join(", ");
		return `${formatCalendarEntry(entries[0])} ${t("(+{n} more slots)", { n: entries.length - 1 })}`;
	}
	if (schedule.kind === "raw") return `Cron ${schedule.expr ?? ""}`.trim();
	return "Cron";
}

/** One-line prompt preview for a cron job row. */
export function cronPromptPreview(job, max = 140) {
	const flat = String(job?.prompt ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * One line that says what the last run concluded. A run's text is its whole
 * narration ("Sayfa 429 verdi, tekrar deneyeceğim…") followed by the answer,
 * so prefer the last markdown section, then the last paragraph.
 */
export function lastRunSummary(text, max = 160) {
	const raw = String(text ?? "").trim();
	if (!raw) return "";
	const headings = [...raw.matchAll(/^#{1,3}\s+(.+)$/gm)];
	let section = raw;
	if (headings.length) section = raw.slice(headings.at(-1).index);
	else {
		const paragraphs = raw.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
		section = paragraphs.at(-1) ?? raw;
	}
	const plain = section
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^#{1,3}\s+/gm, "")
		.replace(/\*\*|__|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}
