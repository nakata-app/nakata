// Nakata CronCreate tool, schedule a recurring Nakata headless run via launchd
// (macOS) or the user crontab (Linux). Shell-backed cron entries quote every
// user/config value; labels are filename-safe identifiers.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import { invalidatePersistentCronCache } from "../tasks/schedule-badge.ts";
import {
	compactPromptText,
	formatCountdown,
	formatScheduleCadence,
} from "../tasks/schedule-summary.ts";
import {
	formatLocalClock,
	nextCronDate,
	parseCronExpression,
} from "../tasks/session-scheduler.ts";

const LABEL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PROMPT_CHARS = 100_000;
const MAX_LAUNCHD_CALENDAR_ENTRIES = 120;

export type LaunchdSchedule =
	| { kind: "calendar"; entries: Record<string, number>[] }
	| { kind: "interval"; seconds: number };

export function cronHeadlessArgs(prompt: string): string[] {
	return ["-p", prompt, "--output-format", "json"];
}

function validNumberField(
	field: string,
	min: number,
	max: number,
	allowSevenSunday = false,
): boolean {
	const value = Number(field);
	return (
		/^\d+$/.test(field) &&
		Number.isInteger(value) &&
		value >= min &&
		value <= (allowSevenSunday ? Math.max(max, 7) : max)
	);
}

function validateAtom(
	atom: string,
	min: number,
	max: number,
	allowSevenSunday = false,
): boolean {
	const [base, stepRaw] = atom.split("/");
	if (atom.split("/").length > 2) return false;
	if (stepRaw !== undefined && !validNumberField(stepRaw, 1, max - min + 1)) {
		return false;
	}
	if (base === "*") return true;
	const range = base.split("-");
	if (range.length === 1) {
		return validNumberField(range[0]!, min, max, allowSevenSunday);
	}
	if (range.length !== 2) return false;
	if (
		!validNumberField(range[0]!, min, max, allowSevenSunday) ||
		!validNumberField(range[1]!, min, max, allowSevenSunday)
	) {
		return false;
	}
	return Number(range[0]) <= Number(range[1]);
}

function validateField(
	field: string,
	min: number,
	max: number,
	allowSevenSunday = false,
): boolean {
	if (!field) return false;
	return field
		.split(",")
		.every((atom) => validateAtom(atom, min, max, allowSevenSunday));
}

function isValidCron(expr: string): boolean {
	const fields = expr.trim().split(/\s+/);
	if (fields.length !== 5) return false;
	return (
		validateField(fields[0]!, 0, 59) &&
		validateField(fields[1]!, 0, 23) &&
		validateField(fields[2]!, 1, 31) &&
		validateField(fields[3]!, 1, 12) &&
		validateField(fields[4]!, 0, 6, true)
	);
}

export function cronToLaunchdInterval(
	cron: string,
): Record<string, unknown> | null {
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) return null;
	const [min, hour, dom, mon, dow] = fields;
	if (
		!/^\d+$/.test(min!) ||
		!/^\d+$/.test(hour!) ||
		dom !== "*" ||
		mon !== "*" ||
		!validNumberField(min!, 0, 59) ||
		!validNumberField(hour!, 0, 23)
	) {
		return null;
	}
	const entry: Record<string, number> = {
		Hour: Number.parseInt(hour!, 10),
		Minute: Number.parseInt(min!, 10),
	};
	if (dow !== "*") {
		if (!validNumberField(dow!, 0, 6, true)) return null;
		entry.Weekday = Number.parseInt(dow!, 10) % 7;
	}
	return entry;
}

export function cronToLaunchdSchedule(cron: string): LaunchdSchedule | null {
	const trimmed = cron.trim();
	const fields = trimmed.split(/\s+/);
	if (fields.length !== 5) return null;
	const parsed = parseCronExpression(trimmed);
	if (!parsed) return null;

	const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = fields as [string, string, string, string, string];

	// Pure every-minute (* * * * *) or stepped minutes (*/N * * * *)
	if (hourRaw === "*" && domRaw === "*" && monRaw === "*" && dowRaw === "*") {
		if (minRaw === "*") return { kind: "interval", seconds: 60 };
		const stepMatch = /^\*\/(\d+)$/.exec(minRaw);
		if (stepMatch) {
			const step = Number.parseInt(stepMatch[1]!, 10);
			if (step >= 1 && step <= 59) {
				if (60 % step === 0) {
					const entries: Record<string, number>[] = [];
					for (let m = 0; m < 60; m += step) entries.push({ Minute: m });
					return { kind: "calendar", entries };
				}
				return { kind: "interval", seconds: step * 60 };
			}
		}
	}

	const mins = minRaw === "*" ? [null] : [...parsed.minutes].sort((a, b) => a - b);
	const hours = hourRaw === "*" ? [null] : [...parsed.hours].sort((a, b) => a - b);
	const mons = monRaw === "*" ? [null] : [...parsed.months].sort((a, b) => a - b);
	const doms = domRaw === "*" ? [null] : [...parsed.doms].sort((a, b) => a - b);
	const dows = dowRaw === "*" ? [null] : [...parsed.dows].sort((a, b) => a - b);

	const buildCombos = (
		dayList: (number | null)[],
		dowList: (number | null)[],
	): Record<string, number>[] | null => {
		const out: Record<string, number>[] = [];
		for (const mon of mons) {
			for (const day of dayList) {
				for (const dow of dowList) {
					for (const hour of hours) {
						for (const min of mins) {
							const entry: Record<string, number> = {};
							if (mon !== null) entry.Month = mon;
							if (day !== null) entry.Day = day;
							if (dow !== null) entry.Weekday = dow;
							if (hour !== null) entry.Hour = hour;
							if (min !== null) entry.Minute = min;
							out.push(entry);
							if (out.length > MAX_LAUNCHD_CALENDAR_ENTRIES) return null;
						}
					}
				}
			}
		}
		return out;
	};

	let entries: Record<string, number>[] | null;
	if (parsed.domRestricted && parsed.dowRestricted) {
		// POSIX Vixie cron unions DOM and DOW when both are restricted.
		const byDom = buildCombos(doms, [null]);
		const byDow = buildCombos([null], dows);
		if (!byDom || !byDow || byDom.length + byDow.length > MAX_LAUNCHD_CALENDAR_ENTRIES) {
			return null;
		}
		entries = [...byDom, ...byDow];
	} else {
		entries = buildCombos(doms, dows);
	}

	if (!entries || entries.length === 0) return null;
	return { kind: "calendar", entries };
}

function renderCalendarDict(entry: Record<string, unknown>, indent: string): string {
	const inner = Object.entries(entry)
		.map(
			([key, value]) =>
				`${indent}\t<key>${escapeXml(key)}</key>\n${indent}\t<integer>${value}</integer>`,
		)
		.join("\n");
	return `${indent}<dict>\n${inner}\n${indent}</dict>`;
}

function isLaunchdSchedule(
	value: Record<string, unknown> | LaunchdSchedule,
): value is LaunchdSchedule {
	return (
		(value.kind === "interval" && typeof value.seconds === "number") ||
		(value.kind === "calendar" && Array.isArray(value.entries))
	);
}

export function buildPlist(
	label: string,
	args: string[],
	calendarInterval: Record<string, unknown> | LaunchdSchedule,
	env?: Record<string, string>,
): string {
	const argXml = args
		.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`)
		.join("\n");
	let scheduleXml: string;
	if (isLaunchdSchedule(calendarInterval) && calendarInterval.kind === "interval") {
		scheduleXml = `\t<key>StartInterval</key>\n\t<integer>${calendarInterval.seconds}</integer>`;
	} else if (isLaunchdSchedule(calendarInterval) && calendarInterval.kind === "calendar") {
		if (calendarInterval.entries.length === 1) {
			scheduleXml = `\t<key>StartCalendarInterval</key>\n${renderCalendarDict(calendarInterval.entries[0]!, "\t")}`;
		} else {
			const dicts = calendarInterval.entries
				.map((entry) => renderCalendarDict(entry, "\t\t"))
				.join("\n");
			scheduleXml = `\t<key>StartCalendarInterval</key>\n\t<array>\n${dicts}\n\t</array>`;
		}
	} else {
		scheduleXml = `\t<key>StartCalendarInterval</key>\n${renderCalendarDict(calendarInterval, "\t")}`;
	}
	const envXml = env
		? `\t<key>EnvironmentVariables</key>\n\t<dict>\n${Object.entries(env)
				.map(
					([key, value]) =>
						`\t\t<key>${escapeXml(key)}</key>\n\t\t<string>${escapeXml(value)}</string>`,
				)
				.join("\n")}\n\t</dict>\n`
		: "";
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${escapeXml(label)}</string>
	<key>ProgramArguments</key>
	<array>
${argXml}
	</array>
${envXml}${scheduleXml}
	<key>StandardOutPath</key>
	<string>${escapeXml(join(nakataStateHome(homedir()), `cron-${label}.log`))}</string>
	<key>StandardErrorPath</key>
	<string>${escapeXml(join(nakataStateHome(homedir()), `cron-${label}.err`))}</string>
	<key>RunAtLoad</key>
	<false/>
</dict>
</plist>
`;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/** POSIX-sh single-quote escaping. Cron invokes the configured command through
 * a shell, so every dynamic value must be one opaque argument. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function appendCrontabEntry(
	cron: string,
	command: string,
): { ok: boolean; error?: string } {
	const readResult = spawnSync("crontab", ["-l"], {
		encoding: "utf8",
		timeout: 5_000,
	});
	if (readResult.status !== 0) {
		const stderr = String(readResult.stderr ?? "").trim();
		// A missing crontab is fine ("no crontab for <user>"). Any other failure
		// must not silently become an empty base that overwrites the user's entries.
		if (!/no crontab/i.test(stderr)) {
			return {
				ok: false,
				error: stderr || `crontab -l exited with status ${readResult.status}`,
			};
		}
	}
	const existing = readResult.status === 0 ? readResult.stdout : "";
	const newLine = `${cron} ${command}`;
	if (existing.split("\n").some((line) => line.trim() === newLine.trim())) {
		return { ok: true };
	}
	const updated = `${existing.replace(/\n$/, "")}\n${newLine}\n`;
	const writeResult = spawnSync("crontab", ["-"], {
		input: updated,
		encoding: "utf8",
		timeout: 5_000,
	});
	if (writeResult.status !== 0) {
		return {
			ok: false,
			error: writeResult.stderr?.slice(0, 2_000) || "crontab write failed",
		};
	}
	return { ok: true };
}

export const cronCreateTool: Tool = {
	name: "CronCreate",
	description:
		"Schedule a recurring Nakata headless run using a 5-field cron expression. " +
		"On macOS this installs a launchd agent; on Linux it appends a user crontab entry. " +
		"label must contain only letters, digits, dash, underscore.",
	inputSchema: {
		type: "object",
		properties: {
			label: { type: "string", description: "Filename-safe schedule id." },
			cron_expr: { type: "string", description: "5-field cron expression." },
			prompt: { type: "string", description: "Prompt passed to nakata -p." },
		},
		required: ["label", "cron_expr", "prompt"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const label = typeof input.label === "string" ? input.label.trim() : "";
		const cronExpr =
			typeof input.cron_expr === "string" ? input.cron_expr.trim() : "";
		const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
		if (!LABEL_RE.test(label)) {
			return {
				content: "label must be 1-64 letters, digits, dash, or underscore",
				isError: true,
			};
		}
		if (!isValidCron(cronExpr)) {
			return {
				content: `cron_expr must be a valid bounded 5-field cron expression (got: "${cronExpr}")`,
				isError: true,
			};
		}
		if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
			return {
				content: `prompt must be non-empty and <= ${MAX_PROMPT_CHARS} characters`,
				isError: true,
			};
		}

		const nakataBin =
			nakataEnv("BIN", ctx.env) ?? nakataEnv("BIN") ?? "nakata";
		if (!nakataBin || /[\r\n\0]/.test(nakataBin) || nakataBin.length > 4096) {
			return { content: "NAKATA_BIN/SVELKA_BIN is invalid", isError: true };
		}

		const now = new Date();
		const parsedExpr = parseCronExpression(cronExpr);
		const nextRun = parsedExpr ? nextCronDate(parsedExpr, now) : null;
		const scheduleSummary = formatScheduleCadence({ cronExpression: cronExpr });
		const nextRunLine = nextRun
			? `Next run: in ${formatCountdown(nextRun.getTime() - now.getTime())} (${formatLocalClock(nextRun.getTime())})`
			: "Next run: scheduled";
		const promptSummary = compactPromptText(prompt, 400);

		if (platform() === "darwin") {
			const launchdSchedule = cronToLaunchdSchedule(cronExpr);
			if (!launchdSchedule) {
				return {
					content:
						`macOS launchd could not represent "${cronExpr}" (exceeds ${MAX_LAUNCHD_CALENDAR_ENTRIES} calendar slots). Simplify the expression or use a stepped interval like '*/5 * * * *'.`,
					isError: true,
				};
			}
			const agentLabel = `com.nakata.cron.${label}`;
			const launchAgentsDir = join(homedir(), "Library", "LaunchAgents");
			const plistPath = join(launchAgentsDir, `${agentLabel}.plist`);
			const nakataDir = nakataStateHome(homedir());
			try {
				mkdirSync(nakataDir, { recursive: true, mode: 0o700 });
				mkdirSync(launchAgentsDir, { recursive: true, mode: 0o700 });
				writeFileSync(
					plistPath,
					buildPlist(
						agentLabel,
						[nakataBin, ...cronHeadlessArgs(prompt)],
						launchdSchedule,
						{ NAKATA_CRON: "1", NAKATA_CRON_EXPR: cronExpr },
					),
					{ encoding: "utf8", mode: 0o600 },
				);
			} catch (error) {
				return {
					content: `Failed to install plist: ${
						error instanceof Error ? error.message : String(error)
					}`,
					isError: true,
				};
			}
			spawnSync("launchctl", ["unload", plistPath], {
				encoding: "utf8",
				timeout: 5_000,
			});
			const loadResult = spawnSync("launchctl", ["load", plistPath], {
				encoding: "utf8",
				timeout: 5_000,
			});
			if (loadResult.status !== 0) {
				return {
					content: `Plist written to ${plistPath} but launchctl load failed: ${
						loadResult.stderr?.slice(0, 2_000) || "unknown"
					}`,
					isError: true,
				};
			}
			invalidatePersistentCronCache();
			return {
				content:
					`Cron job installed and loaded.\n` +
					`Label: ${label} (${agentLabel})\n` +
					`Schedule: ${scheduleSummary}\n` +
					`${nextRunLine}\n` +
					`Prompt: ${promptSummary}\n` +
					`Plist: ${plistPath}\n` +
					`Logs: ~/.nakata/cron-${agentLabel}.log`,
			};
		}

		const logPath = join(nakataStateHome(homedir()), `cron-${label}.log`);
		try {
			mkdirSync(nakataStateHome(homedir()), { recursive: true, mode: 0o700 });
		} catch (error) {
			return {
				content: `Failed to create ~/.nakata: ${
					error instanceof Error ? error.message : String(error)
				}`,
				isError: true,
			};
		}
		const command = `${shellQuote(nakataBin)} ${cronHeadlessArgs(prompt).map(shellQuote).join(" ")} >> ${shellQuote(logPath)} 2>&1`;
		const result = appendCrontabEntry(cronExpr, command);
		if (!result.ok) {
			return {
				content: `Failed to update crontab: ${result.error ?? "unknown error"}`,
				isError: true,
			};
		}
		invalidatePersistentCronCache();
		return {
			content:
				`Cron job installed via crontab.\n` +
				`Label: ${label}\n` +
				`Schedule: ${scheduleSummary}\n` +
				`${nextRunLine}\n` +
				`Prompt: ${promptSummary}\n` +
				`Command: ${command}\n` +
				`Logs: ${logPath}`,
		};
	},
};
