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

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { spawnSync } from "node:child_process";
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

			const lines = files.map((f) => {
				const label = f.replace(/\.plist$/, "");
				const prefix = label.startsWith(CRON_PREFIX) ? CRON_PREFIX : LEGACY_CRON_PREFIX;
				const shortLabel = label.slice(prefix.length);
				let schedule = "(schedule unknown)";
				let prompt = "(prompt unknown)";
				try {
					const xml = readFileSync(join(dir, f), "utf8");
					schedule = describeSchedule(plistInt(xml, "Hour"), plistInt(xml, "Minute"), plistInt(xml, "Weekday"));
					prompt = plistPrompt(xml) ?? prompt;
				} catch {
					// keep the unknowns; a malformed/foreign plist must not abort the list
				}
				const state = launchctlJobState(loadedText, label);
				const promptPreview = prompt.length > 60 ? prompt.slice(0, 57) + "..." : prompt;
				return `• ${shortLabel}  [${state}]  ${schedule}\n    prompt: ${promptPreview}`;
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
