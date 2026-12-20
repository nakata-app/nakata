// Owner notifications for bots: macOS desktop notifications and optional
// webhook delivery when configured via `nakata bot notify webhook <url>`.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import type { Approval } from "./approvals.ts";

export interface NotifyConfig {
	webhook?: { url: string; approvals?: boolean; failures?: boolean };
}

const configPath = (home = homedir()) => join(nakataStateHome(home), "bots", "notify.json");

export function loadNotifyConfig(home = homedir()): NotifyConfig {
	try {
		return existsSync(configPath(home)) ? (JSON.parse(readFileSync(configPath(home), "utf8")) as NotifyConfig) : {};
	} catch {
		return {};
	}
}

export function saveNotifyConfig(config: NotifyConfig, home = homedir()): void {
	mkdirSync(join(nakataStateHome(home), "bots"), { recursive: true, mode: 0o700 });
	writeFileSync(configPath(home), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

export function desktopNotice(title: string, body: string, env: NodeJS.ProcessEnv = process.env): void {
	if (platform() !== "darwin" || env.NAKATA_BOT_QUIET === "1") return;
	spawnSync(
		"osascript",
		["-e", `display notification "${appleScriptString(body)}" with title "${appleScriptString(title)}"`],
		{ timeout: 5_000 },
	);
}

/** Escape a value for embedding in an AppleScript double-quoted string. */
export function appleScriptString(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\s+/g, " ")
		.slice(0, 200);
}

export async function sendWebhookNotice(config: NotifyConfig, message: string): Promise<boolean> {
	const hook = config.webhook;
	if (!hook?.url) return false;
	try {
		const response = await fetch(hook.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message }),
			signal: AbortSignal.timeout(8_000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

export function approvalMessage(a: Approval): string {
	return `${a.bot} needs approval: ${a.summary}\nReason: ${a.why}\nRun: nakata bot approve ${a.id} | nakata bot deny ${a.id}`;
}

/**
 * Fire-and-forget: a notification failure must never block the run.
 */
export function notifyApprovalPending(a: Approval, home = homedir(), env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	desktopNotice(`${a.bot} needs approval`, a.summary, env);
	const config = loadNotifyConfig(home);
	const target: NotifyConfig = env.NAKATA_BOT_NOTIFY_URL
		? { webhook: { url: env.NAKATA_BOT_NOTIFY_URL } }
		: config.webhook?.approvals === false
			? {}
			: config;
	return sendWebhookNotice(target, approvalMessage(a));
}
