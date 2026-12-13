import { gatewayPath, hasControl, MAX_BODY_BYTES, MAX_CONFIG_BYTES, numericId, readGatewayFile, safeJson, strongSecret, validJid, validToken } from "./security.ts";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import type { GatewayConfig } from "./types.ts";

const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

function nonEmpty(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim() || hasControl(value) || Buffer.byteLength(value) > 4096)
		throw new Error(`gateway config: ${field} is required`);
	return value.trim();
}

function envName(value: unknown, field: string): string {
	const name = nonEmpty(value, field);
	if (!ENV_NAME.test(name))
		throw new Error(
			`gateway config: ${field} must be an environment variable name`,
		);
	return name;
}

function profile(value: unknown, field: string): string {
	const name = nonEmpty(value, field).toLowerCase();
	if (!PROFILE.test(name)) throw new Error(`gateway config: invalid ${field}`);
	return name;
}

function objectValue(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`gateway config: ${field} must be an object`);
	}
	return value as Record<string, unknown>;
}

export function loadGatewayConfig(
	path: string =
		process.env.SVELKA_CHANNEL_GATEWAY_CONFIG?.trim() ||
		join(runtimeHome(), ".svelka", "gateway.json"),
): GatewayConfig {
	let raw: Record<string, unknown>;
	try {
		path = gatewayPath(path);
		const file = readGatewayFile(path, MAX_CONFIG_BYTES);
		raw = safeJson(file.text) as Record<string, unknown>;
		if ((file.mode & 0o022) !== 0) throw new Error("gateway config is writable by others");
		const channels = raw?.channels as Record<string, unknown> | undefined;
		const personal = channels?.whatsappPersonal as Record<string, unknown> | undefined;
		if (personal?.customerSync !== undefined && (file.mode & 0o077) !== 0)
			throw new Error("gateway config containing credentials must be private");
	} catch (err) {
		throw new Error(
			`cannot load gateway config ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("gateway config must be a JSON object");
	if (raw.host !== undefined && (typeof raw.host !== "string" || hasControl(raw.host) || raw.host.length > 253))
		throw new Error("gateway config: invalid host");
	const channels = raw.channels === undefined ? {} : objectValue(raw.channels, "channels");
	const stateRaw =
		typeof raw.statePath === "string" && raw.statePath.trim()
			? raw.statePath.trim()
			: join(runtimeHome(), ".svelka", "gateway", "state.json");
	const config: GatewayConfig = {
		host:
			typeof raw.host === "string" && raw.host.trim()
				? raw.host.trim()
				: "127.0.0.1",
		port:
			Number.isInteger(raw.port) &&
			Number(raw.port) >= 0 &&
			Number(raw.port) <= 65535
				? Number(raw.port)
				: 8787,
		statePath: isAbsolute(stateRaw)
			? stateRaw
			: resolve(dirname(path), stateRaw),
		maxBodyBytes:
			Number.isInteger(raw.maxBodyBytes) && Number(raw.maxBodyBytes) > 0 && Number(raw.maxBodyBytes) <= MAX_BODY_BYTES
				? Number(raw.maxBodyBytes)
				: 1_000_000,
		timeoutMs:
			Number.isInteger(raw.timeoutMs) && Number(raw.timeoutMs) > 0 && Number(raw.timeoutMs) <= 600_000
				? Number(raw.timeoutMs)
				: 10 * 60_000,
	};

	if (channels.api !== undefined) {
		const c = objectValue(channels.api, "channels.api");
		const profiles = Array.isArray(c.profiles)
			? c.profiles.map((v, i) => profile(v, `channels.api.profiles[${i}]`))
			: [];
		if (profiles.length === 0)
			throw new Error("gateway config: channels.api.profiles is required");
		const defaultProfile =
			c.defaultProfile === undefined
				? profiles[0]
				: profile(c.defaultProfile, "channels.api.defaultProfile");
		if (!profiles.includes(defaultProfile))
			throw new Error("gateway config: api defaultProfile must be in profiles");
		config.api = {
			tokenEnv: envName(c.tokenEnv, "channels.api.tokenEnv"),
			profiles: [...new Set(profiles)],
			defaultProfile,
		};
	}
	if (channels.telegram !== undefined) {
		const c = objectValue(channels.telegram, "channels.telegram");
		const allowRaw = Array.isArray(c.allowFrom) ? c.allowFrom : [];
		const allowFrom = allowRaw.map((value, index) =>
			(() => {
				const id = numericId(nonEmpty(value, `channels.telegram.allowFrom[${index}]`));
				if (!id) throw new Error("gateway config: invalid Telegram sender");
				return id;
			})(),
		);
		if (c.public !== undefined && typeof c.public !== "boolean") {
			throw new Error("gateway config: channels.telegram.public must be a boolean");
		}
		const allowPublic = c.public === true;
		if (allowFrom.length === 0 && !allowPublic) {
			throw new Error(
				"gateway config: channels.telegram.allowFrom is required unless channels.telegram.public is true",
			);
		}
		config.telegram = {
			profile: profile(c.profile, "channels.telegram.profile"),
			secretTokenEnv: envName(
				c.secretTokenEnv,
				"channels.telegram.secretTokenEnv",
			),
			botTokenEnv: envName(c.botTokenEnv, "channels.telegram.botTokenEnv"),
			allowFrom: [...new Set(allowFrom)],
			allowPublic,
		};
	}
	if (channels.slack !== undefined) {
		const c = objectValue(channels.slack, "channels.slack");
		config.slack = {
			profile: profile(c.profile, "channels.slack.profile"),
			signingSecretEnv: envName(
				c.signingSecretEnv,
				"channels.slack.signingSecretEnv",
			),
			botTokenEnv: envName(c.botTokenEnv, "channels.slack.botTokenEnv"),
		};
	}
	if (channels.discord !== undefined) {
		const c = objectValue(channels.discord, "channels.discord");
		config.discord = {
			profile: profile(c.profile, "channels.discord.profile"),
			publicKeyEnv: envName(c.publicKeyEnv, "channels.discord.publicKeyEnv"),
		};
	}
	if (channels.whatsapp !== undefined) {
		const c = objectValue(channels.whatsapp, "channels.whatsapp");
		config.whatsapp = {
			profile: profile(c.profile, "channels.whatsapp.profile"),
			verifyTokenEnv: envName(
				c.verifyTokenEnv,
				"channels.whatsapp.verifyTokenEnv",
			),
			appSecretEnv: envName(c.appSecretEnv, "channels.whatsapp.appSecretEnv"),
			accessTokenEnv: envName(
				c.accessTokenEnv,
				"channels.whatsapp.accessTokenEnv",
			),
			phoneNumberId: nonEmpty(
				c.phoneNumberId,
				"channels.whatsapp.phoneNumberId",
			),
		};
	}
	if (channels.whatsappPersonal !== undefined) {
		const c = objectValue(channels.whatsappPersonal, "channels.whatsappPersonal");
		const p = profile(c.profile, "channels.whatsappPersonal.profile");
		const allowRaw = Array.isArray(c.allowFrom) ? c.allowFrom : [];
		const allowFrom = allowRaw.map((v, i) => {
			const jid = nonEmpty(v, `channels.whatsappPersonal.allowFrom[${i}]`);
			if (!validJid(jid) || v !== jid) {
				throw new Error(
					`gateway config: channels.whatsappPersonal.allowFrom[${i}] must be a WhatsApp JID (…@s.whatsapp.net or …@g.us)`,
				);
			}
			return jid;
		});
		if (allowFrom.length === 0)
			throw new Error(
				"gateway config: channels.whatsappPersonal.allowFrom is required",
			);
		const authRaw =
			typeof c.authDir === "string" && c.authDir.trim()
				? c.authDir.trim()
				: join(runtimeHome(), ".svelka", "whatsapp", p);
		config.whatsappPersonal = {
			profile: p,
			authDir: isAbsolute(authRaw) ? authRaw : resolve(dirname(path), authRaw),
			allowFrom: [...new Set(allowFrom)],
		};
		if (c.replyDefault !== undefined) {
			if (c.replyDefault !== "on" && c.replyDefault !== "off")
				throw new Error('gateway config: channels.whatsappPersonal.replyDefault must be "on" or "off"');
			config.whatsappPersonal.replyDefault = c.replyDefault;
		}
		if (c.pairingNumber !== undefined) {
			const n = nonEmpty(c.pairingNumber, "channels.whatsappPersonal.pairingNumber");
			if (!/^[1-9]\d{7,14}$/.test(n))
				throw new Error("gateway config: channels.whatsappPersonal.pairingNumber must be digits with the country code, no +");
			config.whatsappPersonal.pairingNumber = n;
		}
		if (c.customerSync !== undefined) {
			const sc = objectValue(
				c.customerSync,
				"channels.whatsappPersonal.customerSync",
			);
			config.whatsappPersonal.customerSync = {
				listUrl: nonEmpty(sc.listUrl, "channels.whatsappPersonal.customerSync.listUrl"),
				verifyUrl: nonEmpty(sc.verifyUrl, "channels.whatsappPersonal.customerSync.verifyUrl"),
				token: nonEmpty(sc.token, "channels.whatsappPersonal.customerSync.token"),
			};
		}
	}
	if (channels.imessage !== undefined) {
		const c = objectValue(channels.imessage, "channels.imessage");
		const p = profile(c.profile, "channels.imessage.profile");
		const allowRaw = Array.isArray(c.allowFrom) ? c.allowFrom : [];
		const allowFrom = allowRaw.map((v, i) =>
			nonEmpty(v, `channels.imessage.allowFrom[${i}]`),
		);
		if (allowFrom.length === 0)
			throw new Error(
				"gateway config: channels.imessage.allowFrom is required",
			);
		const dbRaw =
			typeof c.dbPath === "string" && c.dbPath.trim()
				? c.dbPath.trim()
				: join(homedir(), "Library", "Messages", "chat.db");
		config.imessage = {
			profile: p,
			allowFrom: [...new Set(allowFrom)],
			dbPath: isAbsolute(dbRaw) ? dbRaw : resolve(dirname(path), dbRaw),
		};
		if (c.pollMs !== undefined) {
			const n = c.pollMs;
			if (typeof n !== "number" || !Number.isInteger(n) || n < 500) {
				throw new Error(
					"gateway config: channels.imessage.pollMs must be an integer >= 500",
				);
			}
			config.imessage.pollMs = n;
		}
		if (c.readOnly !== undefined) {
			if (typeof c.readOnly !== "boolean")
				throw new Error(
					"gateway config: channels.imessage.readOnly must be a boolean",
				);
			config.imessage.readOnly = c.readOnly;
		}
	}
	if (
		!config.api &&
		!config.telegram &&
		!config.slack &&
		!config.discord &&
		!config.whatsapp &&
		!config.whatsappPersonal &&
		!config.imessage
	) {
		throw new Error("gateway config: at least one channel is required");
	}
	return config;
}

export function assertGatewayEnvironment(
	config: GatewayConfig,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const names = [
		config.api?.tokenEnv,
		config.telegram?.secretTokenEnv,
		config.telegram?.botTokenEnv,
		config.slack?.signingSecretEnv,
		config.slack?.botTokenEnv,
		config.discord?.publicKeyEnv,
		config.whatsapp?.verifyTokenEnv,
		config.whatsapp?.appSecretEnv,
		config.whatsapp?.accessTokenEnv,
	].filter((name): name is string => Boolean(name));
	const missing = names.filter((name) => !validToken(env[name]));
	if (missing.length > 0)
		throw new Error(`gateway environment missing: ${missing.join(", ")}`);
}

export function assertGatewayBinding(config: GatewayConfig, env: NodeJS.ProcessEnv = process.env): void {
	if (["127.0.0.1", "::1", "localhost"].includes(config.host)) return;
	const secrets = [config.api?.tokenEnv, config.telegram?.secretTokenEnv,
		config.slack?.signingSecretEnv, config.whatsapp?.verifyTokenEnv, config.whatsapp?.appSecretEnv]
		.filter((name): name is string => Boolean(name));
	if (!secrets.length || secrets.some((name) => !strongSecret(env[name])))
		throw new Error("non-loopback gateway requires strong auth secrets");
}
