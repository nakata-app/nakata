// Owner notifications for bots: a macOS notice always, and a WhatsApp message
// when the owner opted in with `nakata bot notify whatsapp <recipient>` (sent
// through the local bridge, default http://localhost:8080/api/send).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import type { Approval } from "./approvals.ts";

export interface NotifyConfig {
	whatsapp?: { recipient: string; url?: string; approvals?: boolean; failures?: boolean };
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
	const clean = (value: string) => value.replace(/[\\"]/g, " ").replace(/\s+/g, " ").slice(0, 200);
	spawnSync("osascript", ["-e", `display notification "${clean(body)}" with title "${clean(title)}"`], { timeout: 5_000 });
}

export async function sendWhatsApp(config: NotifyConfig, message: string): Promise<boolean> {
	const wa = config.whatsapp;
	if (!wa?.recipient) return false;
	try {
		const response = await fetch(wa.url ?? "http://localhost:8080/api/send", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ recipient: wa.recipient, message }),
			signal: AbortSignal.timeout(8_000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

export function approvalMessage(a: Approval): string {
	return `${a.bot} onay bekliyor: ${a.summary}\nNeden: ${a.why}\nCevapla: onay ${a.id} · ret ${a.id}\n(ya da masaüstü Bots / nakata bot approve|deny ${a.id})`;
}

/**
 * Fire-and-forget: a notification failure must never block the run. A run
 * asked from WhatsApp (NAKATA_BOT_NOTIFY_JID) asks in that chat; otherwise
 * the owner's opt-in config decides.
 */
export function notifyApprovalPending(a: Approval, home = homedir(), env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	desktopNotice(`${a.bot} needs approval`, a.summary, env);
	const config = loadNotifyConfig(home);
	const chat = env.NAKATA_BOT_NOTIFY_JID;
	const target: NotifyConfig = chat
		? { whatsapp: { recipient: chat, url: env.NAKATA_BOT_NOTIFY_URL ?? config.whatsapp?.url } }
		: config.whatsapp?.approvals === false
			? {}
			: config;
	return sendWhatsApp(target, approvalMessage(a));
}
