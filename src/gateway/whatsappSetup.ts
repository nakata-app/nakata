import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { runtimeHome } from "../profile/runtime.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import {
	abortableDelay,
	gatewayPath as safePath,
	hasControl,
	MAX_CONFIG_BYTES,
	MAX_STATE_BYTES,
	missingGatewayFile,
	readGatewayFile,
	safeJson,
	validJid,
	writeGatewayFile,
} from "./security.ts";

// WhatsApp daemon default model. Moved here from gemini-2.5-flash on
// 2026-07-25: on the same free tier, measured latency is 0.54s vs ~1.5s.
// If NAKATA_MODEL is set it wins; this is only the default.
const WHATSAPP_DEFAULT_MODEL = "gemini-3.5-flash-lite";
const LAUNCHD_LABEL = "com.nakata.whatsapp";
const LEGACY_LAUNCHD_LABEL = "com.svelka.whatsapp";

function nakataDir(): string {
	return nakataStateHome(runtimeHome());
}

function gatewayPath(): string {
	const override = nakataEnv("CHANNEL_GATEWAY_CONFIG");
	if (override !== undefined && hasControl(override))
		throw new Error("invalid gateway config path");
	return override?.trim() || join(nakataDir(), "gateway.json");
}

function plistPath(label: string = LAUNCHD_LABEL): string {
	// launchd itself is host-scoped even when Nakata state is profile-scoped.
	return join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

function daemonLogPath(): string {
	return join(nakataDir(), "whatsapp-daemon.log");
}

function daemonScriptPath(): string {
	return join(nakataDir(), "whatsapp-daemon.sh");
}

function whatsappEntryPath(): string {
	const override = nakataEnv("WHATSAPP_ENTRY")?.trim();
	if (override) return resolve(override);
	const sourceRoot = nakataEnv("SOURCE_ROOT")?.trim();
	if (sourceRoot) return join(resolve(sourceRoot), "bin", "nakata-whatsapp.ts");
	return fileURLToPath(
		new URL("../../bin/nakata-whatsapp.ts", import.meta.url),
	);
}

export function resolveWaPairEntryPath(): string {
	const override = nakataEnv("WA_PAIR_ENTRY")?.trim();
	if (override) return resolve(override);
	const sourceRoot = nakataEnv("SOURCE_ROOT")?.trim();
	if (sourceRoot) return join(resolve(sourceRoot), "bin", "wa-pair.ts");
	return fileURLToPath(new URL("../../bin/wa-pair.ts", import.meta.url));
}

export function resolveBunBinary(): string {
	const override = nakataEnv("BUN_BIN")?.trim();
	if (override) return resolve(override);
	if (basename(process.execPath).toLowerCase().startsWith("bun"))
		return process.execPath;
	const found = spawnSync("/usr/bin/env", ["sh", "-lc", "command -v bun"], {
		encoding: "utf8",
	});
	const candidate = found.status === 0 ? found.stdout.trim() : "";
	if (!candidate) {
		throw new Error(
			"cannot locate Bun; set NAKATA_BUN_BIN to the Bun executable",
		);
	}
	return candidate;
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function xmlEscape(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function parseConfig(path: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		const file = readGatewayFile(path, MAX_CONFIG_BYTES);
		if (file.mode & 0o022) throw new Error("gateway config writable by others");
		parsed = safeJson(file.text);
	} catch (err) {
		if (missingGatewayFile(err)) return {};
		throw new Error(
			`cannot parse gateway config ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`gateway config ${path} must contain a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

function recordValue(value: unknown, label: string): Record<string, unknown> {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must be an object`);
	}
	return value as Record<string, unknown>;
}

/** Convert a phone number (or pre-formatted id) into a WhatsApp JID. */
export function toJid(input: string, group: boolean): string {
	if (
		typeof input !== "string" ||
		hasControl(input) ||
		input.length > 100 ||
		typeof group !== "boolean"
	)
		throw new Error("invalid WhatsApp address");
	if (validJid(input) && input.endsWith(group ? "@g.us" : "@s.whatsapp.net"))
		return input;
	if (group) {
		if (!/^[0-9 -]+$/.test(input)) throw new Error("invalid group id");
		const digits = input.replace(/[^0-9-]/g, "");
		if (!validJid(`${digits}@g.us`)) throw new Error("invalid group id");
		return `${digits}@g.us`;
	}
	if (!/^\+?[0-9 ()-]+$/.test(input)) throw new Error("invalid phone number");
	const digits = input.replace(/[^0-9]/g, "");
	if (digits.length < 8 || !validJid(`${digits}@s.whatsapp.net`))
		throw new Error(`invalid phone number: ${input} (need at least 8 digits)`);
	return `${digits}@s.whatsapp.net`;
}

/** Merge the given JIDs into channels.whatsappPersonal.allowFrom, preserving
 *  other channels and existing entries (deduplicated). */
export function writeWhatsAppPersonal(jids: string[]): void {
	if (!Array.isArray(jids) || !jids.every(validJid))
		throw new Error("invalid WhatsApp allowFrom");
	const path = safePath(gatewayPath());
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	withDirLock(
		`${path}.lock`,
		() => {
			const raw = parseConfig(path);
			const channels = recordValue(raw.channels, "gateway config channels");
			const existing = recordValue(
				channels.whatsappPersonal,
				"channels.whatsappPersonal",
			);
			const existingAllow = existing.allowFrom;
			if (
				existingAllow !== undefined &&
				(!Array.isArray(existingAllow) || !existingAllow.every(validJid))
			) {
				throw new Error(
					"channels.whatsappPersonal.allowFrom must be a string array",
				);
			}
			if (
				(existing.profile !== undefined &&
					(typeof existing.profile !== "string" ||
						!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(existing.profile) ||
						hasControl(existing.profile))) ||
				(existing.authDir !== undefined &&
					(typeof existing.authDir !== "string" ||
						!existing.authDir ||
						hasControl(existing.authDir)))
			)
				throw new Error("invalid WhatsApp setup config");
			const allowFrom = Array.from(
				new Set([...((existingAllow as string[] | undefined) ?? []), ...jids]),
			);
			channels.whatsappPersonal = {
				...existing,
				profile: typeof existing.profile === "string" ? existing.profile : "wp",
				allowFrom,
				...(typeof existing.authDir === "string"
					? { authDir: existing.authDir }
					: {}),
			};
			raw.channels = channels;
			writeGatewayFile(
				path,
				`${JSON.stringify(raw, null, 2)}\n`,
				MAX_CONFIG_BYTES,
			);
		},
		5000,
	);
}

export function daemonScript(
	bunBinary: string,
	entryPath: string,
	configPath: string = gatewayPath(),
	home: string = runtimeHome(),
	model: string = nakataEnv("MODEL") ?? WHATSAPP_DEFAULT_MODEL,
): string {
	if (
		![bunBinary, entryPath, configPath, home, model].every(
			(v) => typeof v === "string" && v.length > 0 && !hasControl(v),
		)
	)
		throw new Error("invalid daemon setup input");
	return [
		"#!/bin/zsh",
		"set -euo pipefail",
		`export NAKATA_RUNTIME_HOME=${shellQuote(home)}`,
		`export NAKATA_CHANNEL_GATEWAY_CONFIG=${shellQuote(configPath)}`,
		`export NAKATA_MODEL=${shellQuote(model)}`,
		`exec ${shellQuote(bunBinary)} run ${shellQuote(entryPath)}`,
		"",
	].join("\n");
}

function installDaemonScript(bunBinary: string, entryPath: string): void {
	const path = daemonScriptPath();
	writeGatewayFile(path, daemonScript(bunBinary, entryPath), MAX_CONFIG_BYTES);
}

export function plistXml(scriptPath: string = daemonScriptPath()): string {
	const logPath = daemonLogPath();
	if (hasControl(scriptPath) || hasControl(logPath))
		throw new Error("invalid daemon plist input");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>${xmlEscape(scriptPath)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}
export function launchdUnload(): void {
	if (process.platform !== "darwin") return;
	for (const label of [LAUNCHD_LABEL, LEGACY_LAUNCHD_LABEL]) {
		const path = plistPath(label);
		try {
			readGatewayFile(path, MAX_CONFIG_BYTES);
		} catch (error) {
			if (missingGatewayFile(error)) continue;
			throw error;
		}
		const out = spawnSync("launchctl", ["unload", path], { encoding: "utf8" });
		if (out.status !== 0)
			throw new Error(out.stderr.trim() || "launchctl unload failed");
	}
}

export function launchdLoad(bunBinary?: string, entryPath?: string): void {
	if (process.platform !== "darwin") return;
	launchdUnload();
	const resolvedBunBinary = bunBinary ?? resolveBunBinary();
	const resolvedEntryPath = entryPath ?? whatsappEntryPath();
	installDaemonScript(resolvedBunBinary, resolvedEntryPath);
	const path = plistPath();
	writeGatewayFile(path, plistXml(), MAX_CONFIG_BYTES);
	const out = spawnSync("launchctl", ["load", path], { encoding: "utf8" });
	if (out.status !== 0)
		throw new Error(out.stderr.trim() || "launchctl load failed");
}

/** Headless pairing: write the JID, spawn the daemon to show the QR, wait for
 *  connection, then install the launchd daemon. Returns a status message. */
export async function runCliPairing(
	phoneArg: string,
	group: boolean,
): Promise<string> {
	const isMac = process.platform === "darwin";
	let jid: string;
	try {
		jid = toJid(phoneArg, group);
	} catch (err) {
		return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
	}

	let bunBinary: string;
	let entryPath: string;
	try {
		bunBinary = resolveBunBinary();
		entryPath = whatsappEntryPath();
		if (!existsSync(entryPath))
			throw new Error(`WhatsApp entrypoint not found: ${entryPath}`);
		writeWhatsAppPersonal([jid]);
		if (isMac) launchdUnload();
	} catch (err) {
		return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
	}

	const logPath = daemonLogPath();
	try {
		readGatewayFile(logPath, MAX_STATE_BYTES);
		rmSync(safePath(logPath));
	} catch (error) {
		if (!missingGatewayFile(error)) return "ERROR: unsafe daemon log";
	}
	const child = spawn(bunBinary, ["run", entryPath], {
		stdio: ["ignore", "inherit", "inherit"],
		env: {
			...process.env,
			NAKATA_MODEL: nakataEnv("MODEL") ?? WHATSAPP_DEFAULT_MODEL,
		},
	});

	const controller = new AbortController();
	child.once("error", () => controller.abort());
	child.once("exit", () => controller.abort());
	let connected: boolean;
	try {
		connected = await waitForConnection(120_000, controller.signal);
	} catch {
		return "ERROR: unsafe daemon log";
	} finally {
		child.kill();
	}
	if (!connected) {
		return (
			"QR not scanned within 120s. Link it from WhatsApp > Linked Devices and retry.\n" +
			"Then run /whatsapp to install the launchd daemon."
		);
	}
	if (isMac) {
		try {
			launchdLoad(bunBinary, entryPath);
		} catch (err) {
			return `WhatsApp paired, but daemon install failed: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	const model = nakataEnv("MODEL") ?? WHATSAPP_DEFAULT_MODEL;
	return [
		"✓ WhatsApp connected and installed as a daemon.",
		`  JID        : ${jid}`,
		`  Model      : ${model}`,
		`  launchd    : ${isMac ? `${LAUNCHD_LABEL} (starts automatically)` : "macOS only"}`,
		"",
		"Chat control:",
		"  send '1'  → bot stays silent (you take over)",
		"  send '2'  → bot resumes",
		"Note: removing it from WhatsApp > Linked Devices wipes creds; scan again.",
	].join("\n");
}

async function waitForConnection(
	timeoutMs: number,
	signal: AbortSignal,
): Promise<boolean> {
	const start = Date.now();
	while (!signal.aborted && Date.now() - start < timeoutMs) {
		try {
			const data = readGatewayFile(daemonLogPath(), MAX_STATE_BYTES).text;
			if (
				data.includes("whatsapp-personal: connected") ||
				data.includes("opened connection to WA")
			)
				return true;
		} catch (error) {
			if (!missingGatewayFile(error)) throw error;
		}
		await abortableDelay(1000, signal);
	}
	return false;
}
