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
