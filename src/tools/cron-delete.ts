// Nakata CronDelete tool, remove a recurring Nakata job created by CronCreate.
//
// macOS: `launchctl unload` the agent (idempotent) then delete its plist at
//   ~/Library/LaunchAgents/com.svelka.cron.<label>.plist.
// Linux: rewrite the crontab without the line for cron-<label>.log.
//
// The reverse of CronCreate. Takes the short label (no com.svelka.cron. prefix),
// matching what CronList prints. No npm dependencies.

import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { spawnSync } from "node:child_process";
import { invalidatePersistentCronCache } from "../tasks/schedule-badge.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const CRON_PREFIX = "com.nakata.cron.";
const LEGACY_CRON_PREFIX = "com.svelka.cron.";

export const cronDeleteTool: Tool = {
	name: "CronDelete",
	description:
		"Remove a recurring Nakata job created by CronCreate, by its label. " +
		"On macOS: unloads the launchd agent and deletes its plist. " +
		"On Linux: removes the matching crontab line. " +
		"Use the short label shown by CronList (without the com.nakata.cron. prefix).",
	inputSchema: {
		type: "object",
		properties: {
			label: {
				type: "string",
				description:
					"The job label to remove (no spaces), as shown by CronList, " +
					"e.g. 'daily-report'. The com.nakata.cron. prefix is added automatically.",
			},
		},
		required: ["label"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		let label = typeof input.label === "string" ? input.label.trim() : "";
		if (!label || /\s/.test(label)) {
			return { content: "label is required and must not contain spaces", isError: true };
		}
		// Tolerate a label passed with the full prefix (CronList shows it short, but
		// the model might echo the loaded name).
		if (label.startsWith(CRON_PREFIX)) label = label.slice(CRON_PREFIX.length);
		if (label.startsWith(LEGACY_CRON_PREFIX)) label = label.slice(LEGACY_CRON_PREFIX.length);

		const plat = platform();

		if (plat === "darwin") {
			const candidates = [CRON_PREFIX, LEGACY_CRON_PREFIX].map((prefix) => {
				const agentLabel = `${prefix}${label}`;
				return { agentLabel, plistPath: join(homedir(), "Library", "LaunchAgents", `${agentLabel}.plist`) };
			});
			const found = candidates.find((candidate) => existsSync(candidate.plistPath));
			if (!found) {
				return { content: `No Nakata cron job named "${label}". Use CronList to see the installed jobs.`, isError: true };
			}
			const { agentLabel, plistPath } = found;
			// Unload first so launchd forgets it; ignore the status (an already-unloaded
			// or never-loaded agent makes unload non-zero, which is not a failure here).
			spawnSync("launchctl", ["unload", plistPath], { encoding: "utf8" });
			try {
				unlinkSync(plistPath);
			} catch (err) {
				return {
					content: `Unloaded ${agentLabel} but failed to delete the plist: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
			invalidatePersistentCronCache();
			return { content: `Removed cron job "${label}" (unloaded ${agentLabel} and deleted ${plistPath}).` };
		}

		// Linux / other: rewrite the crontab without this job's line.
		const read = spawnSync("crontab", ["-l"], { encoding: "utf8" });
		if (read.status !== 0) {
			return { content: `No crontab to remove "${label}" from.`, isError: true };
		}
		const markers = [`.nakata/cron-${label}.log`, `.svelka/cron-${label}.log`];
		const lines = (read.stdout ?? "").split("\n");
		const kept = lines.filter((l) => !markers.some((marker) => l.includes(marker)));
		if (kept.length === lines.length) {
			return {
				content: `No crontab line found for "${label}" (looked for ${markers.join(", ")}). Use CronList to see the installed jobs.`,
				isError: true,
			};
		}
		const updated = kept.join("\n").replace(/\n+$/, "") + "\n";
		const write = spawnSync("crontab", ["-"], { input: updated, encoding: "utf8" });
		if (write.status !== 0) {
			return { content: `Failed to rewrite crontab: ${write.stderr ?? "crontab write failed"}`, isError: true };
		}
		invalidatePersistentCronCache();
		return { content: `Removed cron job "${label}" from the crontab.` };
	},
};
