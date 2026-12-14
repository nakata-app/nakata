import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { nakataEnv } from "../compat/nakata-env.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import { loadBot } from "./bot.ts";
import { executeRun } from "./execute.ts";

interface InboxConfig {
	url: string;
	secret: string;
}

const configPath = (home = homedir()) => join(nakataStateHome(home), "bots", "inbox.config");

export function saveInboxConfig(config: InboxConfig, home = homedir()): void {
	mkdirSync(join(nakataStateHome(home), "bots"), { recursive: true, mode: 0o700 });
	writeFileSync(configPath(home), `${JSON.stringify(config)}\n`, { mode: 0o600 });
}

function loadInboxConfig(home = homedir()): InboxConfig | null {
	return existsSync(configPath(home)) ? (JSON.parse(readFileSync(configPath(home), "utf8")) as InboxConfig) : null;
}

export function replyText(output: string): string {
	for (const line of output.split("\n")) {
		try {
			const event = JSON.parse(line) as { type?: string; result?: string };
			if (event.type === "result" && typeof event.result === "string") return event.result.replace(/\s*\bDONE\s*$/, "").trim();
		} catch {
			continue;
		}
	}
	return "The bot produced no answer.";
}

export async function pollInbox(name: string, home = homedir()): Promise<string> {
	const bot = loadBot(name, home);
	if (!bot) return `no bot named ${name}`;
	const config = loadInboxConfig(home);
	if (!config) return "inbox is not configured: run 'nakata bot inbox <url> <secret>'";
	const call = (path: string, body?: unknown) =>
		fetch(`${config.url.replace(/\/$/, "")}/inbox/${name}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${config.secret}`, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const claim = await call("/claim");
	if (!claim.ok) return `claim failed: ${claim.status}`;
	const { messages } = (await claim.json()) as { messages: { id: number; sender: string; text: string }[] };
	for (const message of messages) {
		const record = await executeRun(bot, message.text, { trigger: "inbox", from: message.sender, home });
		const reply = await call("/reply", { id: message.id, text: record.result || record.error || "The bot produced no answer." });
		if (!reply.ok) return `reply failed for ${message.id}: ${reply.status}`;
	}
	return `${messages.length} message(s) handled`;
}

export function installPoller(name: string, home = homedir()): string | null {
	if (platform() !== "darwin") return "polling job is supported on macOS only";
	const bin = nakataEnv("BIN") ?? "nakata";
	const label = `com.nakata.botpoll.${name}`;
	const path = join(home, "Library", "LaunchAgents", `${label}.plist`);
	mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true, mode: 0o700 });
	writeFileSync(
		path,
		`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${bin}</string>
		<string>bot</string>
		<string>poll</string>
		<string>${name}</string>
	</array>
	<key>StartInterval</key>
	<integer>60</integer>
</dict>
</plist>
`,
		{ mode: 0o600 },
	);
	spawnSync("launchctl", ["unload", path], { timeout: 5_000 });
	const loaded = spawnSync("launchctl", ["load", path], { encoding: "utf8", timeout: 5_000 });
	return loaded.status === 0 ? null : `launchctl load failed: ${loaded.stderr?.slice(0, 500)}`;
}
