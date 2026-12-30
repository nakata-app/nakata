// Nakata CronList tool, list recurring Nakata headless runs created by CronCreate.
//
// macOS: reads ~/Library/LaunchAgents/com.svelka.cron.*.plist, extracts each
//   job's label, schedule (Hour:Minute[/Weekday]) and prompt, and reports whether
//   launchd currently has it loaded.
// Linux: reads `crontab -l` and reports the svelka lines (those writing to
//   ~/.svelka/cron-*.log, the marker CronCreate uses).
//
// Read-only: never mutates a plist or the crontab. The counterpart to CronCreate
// (install) and CronDelete (remove); without it the model can schedule a job but
// cannot see what it scheduled.
//
// No npm dependencies. Pure node:fs + node:child_process.

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { spawnSync } from "node:child_process";
import {
	compactPromptText,
	extractPlistPrompt,
	formatCountdown,
	nextPlistRunDate,
	plistEnvString,
} from "../tasks/schedule-summary.ts";
import { formatLocalClock } from "../tasks/session-scheduler.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const CRON_PREFIX = "com.nakata.cron.";
const LEGACY_CRON_PREFIX = "com.svelka.cron.";

/** Pull the first <integer> following a given <key> in a launchd plist. */
function plistInt(xml: string, key: string): number | null {
	const re = new RegExp(`<key>${key}</key>\\s*<integer>(\\d+)</integer>`);
	const m = xml.match(re);
	return m ? Number.parseInt(m[1], 10) : null;
}

/** The prompt CronCreate stored: the <string> right after the "-p" arg. */
function plistPrompt(xml: string): string | null {
	const args = [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
	const pIdx = args.findIndex((a) => a === "-p");
	return pIdx >= 0 && pIdx + 1 < args.length ? args[pIdx + 1] : null;
}

/** Pull all integer key/value pairs inside a single <dict> XML fragment. */
function parseCalendarDict(dictXml: string): Record<string, number> {
	const out: Record<string, number> = {};
	const re = /<key>(Month|Day|Weekday|Hour|Minute)<\/key>\s*<integer>(\d+)<\/integer>/g;
	for (const m of dictXml.matchAll(re)) {
		out[m[1]!] = Number.parseInt(m[2]!, 10);
	}
	return out;
}

function formatSingleCalendar(entry: Record<string, number>): string {
	const h = entry.Hour;
	const m = entry.Minute;
	const w = entry.Weekday;
	const d = entry.Day;
	const mon = entry.Month;
	if (h !== undefined && m !== undefined) {
		const hhmm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
		if (mon !== undefined && d !== undefined) return `${mon}/${d} at ${hhmm}`;
		if (d !== undefined) return `day ${d} at ${hhmm}`;
		if (w !== undefined) return `weekday ${w} at ${hhmm}`;
		return `daily at ${hhmm}`;
	}
	if (m !== undefined && h === undefined && w === undefined && d === undefined && mon === undefined) {
		return `hourly at :${String(m).padStart(2, "0")}`;
	}
	if (h !== undefined && m === undefined) {
		return `every min of hour ${String(h).padStart(2, "0")}`;
	}
	return Object.entries(entry).map(([k, v]) => `${k}=${v}`).join(" ") || "(schedule unparsed)";
}

/** Describe StartInterval or StartCalendarInterval (dict or array) from a launchd plist. */
export function describePlistSchedule(xml: string): string {
	const intervalSec = plistInt(xml, "StartInterval");
	if (intervalSec !== null) {
		if (intervalSec % 3600 === 0) return `every ${intervalSec / 3600}h`;
		if (intervalSec % 60 === 0) return `every ${intervalSec / 60}m`;
		return `every ${intervalSec}s`;
	}
	const arrayMatch = xml.match(/<key>StartCalendarInterval<\/key>\s*<array>([\s\S]*?)<\/array>/);
	if (arrayMatch) {
		const dicts = [...arrayMatch[1]!.matchAll(/<dict>([\s\S]*?)<\/dict>/g)].map((m) =>
			parseCalendarDict(m[1]!),
		);
		if (dicts.length === 0) return "(schedule unparsed)";
		// Detect regular stepped minutes (e.g. */5 -> Minute: 0, 5, ..., 55)
		if (
			dicts.length >= 2 &&
			dicts.every((d) => Object.keys(d).length === 1 && d.Minute !== undefined)
		) {
			const mins = dicts.map((d) => d.Minute!).sort((a, b) => a - b);
			const step = mins[1]! - mins[0]!;
			if (step > 0 && mins.every((v, i) => v === mins[0]! + i * step) && mins[0] === 0 && 60 % step === 0) {
				return `every ${step}m`;
			}
		}
		if (dicts.length <= 3) {
			return dicts.map(formatSingleCalendar).join(", ");
		}
		return `${formatSingleCalendar(dicts[0]!)} (+${dicts.length - 1} more slots)`;
	}
	const dictMatch = xml.match(/<key>StartCalendarInterval<\/key>\s*<dict>([\s\S]*?)<\/dict>/);
	if (dictMatch) {
		return formatSingleCalendar(parseCalendarDict(dictMatch[1]!));
	}
	return describeSchedule(plistInt(xml, "Hour"), plistInt(xml, "Minute"), plistInt(xml, "Weekday"));
}

function describeSchedule(hour: number | null, minute: number | null, weekday: number | null): string {
	if (hour === null || minute === null) return "(schedule unparsed)";
	const hhmm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
	return weekday === null ? `daily at ${hhmm}` : `weekday ${weekday} at ${hhmm}`;
}

export function launchctlJobState(output: string, label: string): string {
	const row = output.split(/\r?\n/).map(line => line.trim()).find(line => line.endsWith(`\t${label}`));
	if (!row) return "not loaded";
	const [pid = "-", rawStatus = ""] = row.split(/\t+/);
	const status = Number.parseInt(rawStatus, 10);
	if (pid !== "-") return Number.isFinite(status) && status !== 0
		? `loaded · running pid ${pid} · status ${status}`
		: `loaded · running pid ${pid}`;
	if (!Number.isFinite(status)) return "loaded · last status unknown";
	if (status < 0) return `loaded · last signal ${Math.abs(status)}`;
	return `loaded · last exit ${status}`;
}

export const cronListTool: Tool = {
	name: "CronList",
	description:
		"List the recurring Nakata jobs created by CronCreate. " +
		"On macOS: reads com.nakata.cron.* plus legacy com.svelka.cron.* launchd agents and shows each job's " +
		"label, schedule, prompt, and whether launchd currently has it loaded. " +
		"On Linux: shows Nakata (and legacy Svelka) crontab lines. Read-only. " +
		"Use the listed label with CronDelete to remove a job.",
	inputSchema: {
		type: "object",
		properties: {},
		additionalProperties: false,
	},
	readOnly: true,

	async execute(
		_input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const plat = platform();

		if (plat === "darwin") {
			const dir = join(homedir(), "Library", "LaunchAgents");
			if (!existsSync(dir)) {
				return { content: "No Nakata cron jobs (no ~/Library/LaunchAgents directory)." };
			}
			let files: string[];
			try {
				files = readdirSync(dir).filter((f) => (f.startsWith(CRON_PREFIX) || f.startsWith(LEGACY_CRON_PREFIX)) && f.endsWith(".plist"));
			} catch (err) {
				return { content: `Failed to read LaunchAgents: ${err instanceof Error ? err.message : String(err)}`, isError: true };
			}
			if (files.length === 0) {
				return { content: "No Nakata cron jobs scheduled." };
			}
			// One `launchctl list` call; a label appears there only while loaded.
			const loaded = spawnSync("launchctl", ["list"], { encoding: "utf8" });
			const loadedText = loaded.status === 0 ? (loaded.stdout ?? "") : "";

			const now = new Date();
			const lines = files.map((f) => {
				const label = f.replace(/\.plist$/, "");
				const prefix = label.startsWith(CRON_PREFIX) ? CRON_PREFIX : LEGACY_CRON_PREFIX;
				const shortLabel = label.slice(prefix.length);
				let schedule = "(schedule unknown)";
				let cronExpr: string | null = null;
				let nextLine = "";
				let prompt = "(prompt unknown)";
				try {
					const fullPath = join(dir, f);
					const xml = readFileSync(fullPath, "utf8");
					schedule = describePlistSchedule(xml);
					cronExpr = plistEnvString(xml, "NAKATA_CRON_EXPR");
					prompt = extractPlistPrompt(xml) ?? plistPrompt(xml) ?? prompt;
					let anchorMs: number | undefined;
					try {
						anchorMs = statSync(fullPath).mtimeMs;
					} catch {
						anchorMs = undefined;
					}
					const nextRun = nextPlistRunDate(xml, now, anchorMs);
					if (nextRun) {
						nextLine = ` · next in ${formatCountdown(nextRun.getTime() - now.getTime())} (${formatLocalClock(nextRun.getTime())})`;
					}
				} catch {
					// keep the unknowns; a malformed/foreign plist must not abort the list
				}
				const state = launchctlJobState(loadedText, label);
				const exprSuffix = cronExpr && !schedule.includes(cronExpr) ? ` (${cronExpr})` : "";
				const promptPreview = compactPromptText(prompt, 240);
				return `• ${shortLabel}  [${state}]  ${schedule}${exprSuffix}${nextLine}\n    prompt: ${promptPreview}`;
			});
			return {
				content:
					`${files.length} Nakata cron job(s):\n\n${lines.join("\n")}\n\n` +
					`Remove one with CronDelete (label without the ${CRON_PREFIX} prefix).`,
			};
		}

		// Linux / other: crontab
		const res = spawnSync("crontab", ["-l"], { encoding: "utf8" });
		if (res.status !== 0) {
			// status != 0 also means "no crontab for user" on most systems
			return { content: "No svelka cron jobs (empty or no crontab)." };
		}
		const nakataLines = (res.stdout ?? "")
			.split("\n")
			.filter((l) => l.includes(".nakata/cron-") || l.includes(".svelka/cron-") || /\b(?:nakata|svelka)\b/.test(l));
		if (nakataLines.length === 0) {
			return { content: "No Nakata cron jobs in the crontab." };
		}
		return {
			content:
				`${nakataLines.length} Nakata crontab line(s):\n\n${nakataLines.map((l) => `• ${l}`).join("\n")}\n\n` +
				`Remove one with CronDelete (the label used in cron-<label>.log).`,
		};
	},
};
