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

const LABEL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PROMPT_CHARS = 100_000;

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

export function buildPlist(
	label: string,
	args: string[],
	calendarInterval: Record<string, unknown>,
	env?: Record<string, string>,
): string {
	const argXml = args
		.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`)
		.join("\n");
	const intervalXml = Object.entries(calendarInterval)
		.map(
			([key, value]) =>
				`\t\t\t<key>${escapeXml(key)}</key>\n\t\t\t<integer>${value}</integer>`,
		)
		.join("\n");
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
${envXml}	<key>StartCalendarInterval</key>
	<dict>
${intervalXml}
	</dict>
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

		if (platform() === "darwin") {
			const calInterval = cronToLaunchdInterval(cronExpr);
			if (!calInterval) {
				return {
					content:
						"macOS launchd supports only simple 'min hour * * *' or 'min hour * * weekday' schedules.",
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
						calInterval,
						{ NAKATA_CRON: "1" },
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
			return {
				content:
					`Cron job installed and loaded.\nLabel: ${agentLabel}\nSchedule: ${cronExpr}\n` +
					`Plist: ${plistPath}\nLogs: ~/.nakata/cron-${agentLabel}.log`,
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
		return {
			content:
				`Cron job installed via crontab.\nSchedule: ${cronExpr}\n` +
				`Command: ${command}\nLogs: ${logPath}`,
		};
	},
};
