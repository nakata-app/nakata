#!/usr/bin/env bun
import { WebSocket as WsWebSocket } from "ws";

globalThis.WebSocket = WsWebSocket as unknown as typeof globalThis.WebSocket;

// Headless NDJSON QR-pairing mode used by the TUI `/whatsapp` wizard so
// `nakata.bin` never has to inline ~8.4 MiB of Baileys/WAProto/sharp.
if (process.argv.includes("--qr-json")) {
	const { installNakataEnvAliases } = await import("../src/compat/nakata-env.ts");
	const { loadGatewayConfig } = await import("../src/gateway/config.ts");
	const { defaultSocketFactory } = await import("../src/gateway/whatsapp-personal.ts");
	installNakataEnvAliases();

	const emit = (payload: Record<string, unknown>) => {
		process.stdout.write(`${JSON.stringify(payload)}\n`);
	};

	try {
		const cfg = loadGatewayConfig();
		if (!cfg.whatsappPersonal) {
			throw new Error("gateway config has no whatsappPersonal channel");
		}
		const factory = defaultSocketFactory(cfg.whatsappPersonal);
		const { sock, saveCreds } = await factory();

		const shutdown = () => {
			try {
				(sock as { end?: (err?: Error) => void }).end?.();
			} catch {
				/* ignore socket teardown error */
			}
			process.exit(0);
		};
		process.on("SIGTERM", shutdown);
		process.on("SIGINT", shutdown);

		sock.ev.on("creds.update", () => {
			void saveCreds();
		});
		sock.ev.on("connection.update", (u: { qr?: string; connection?: string }) => {
			if (u.qr) emit({ type: "qr", qr: u.qr });
			if (u.connection === "open") {
				Promise.resolve(saveCreds())
					.catch(() => {})
					.finally(() => {
						emit({ type: "open" });
						setTimeout(() => process.exit(0), 50);
					});
			}
		});

		setTimeout(() => {
			emit({ type: "error", message: "WhatsApp pairing timed out after 5 minutes" });
			process.exit(1);
		}, 300_000);
		await new Promise(() => {});
	} catch (err) {
		emit({ type: "error", message: err instanceof Error ? err.message : String(err) });
		process.exit(1);
	}
}

const phone = process.argv[2];
if (!phone || !/^\d{7,15}$/.test(phone)) {
	console.error("usage: bun bin/wa-pair.ts <phone-number>");
	console.error("       phone number without +, e.g. 905445450843");
	process.exit(1);
}

const authDir = process.env.AUTH_DIR || `${process.env.HOME}/.nakata/whatsapp/wp`;
const { mkdirSync } = await import("node:fs");
const { join } = await import("node:path");

interface Logger { log: (m: string) => void }
const log: Logger["log"] = (m) => console.error(m);

mkdirSync(authDir, { recursive: true, mode: 0o700 });
mkdirSync(join(authDir, "outbox", "sent"), { recursive: true });
mkdirSync(join(authDir, "outbox", "failed"), { recursive: true });

const baileys = await import("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const { state, saveCreds } = await baileys.useMultiFileAuthState(authDir);
const { version } = await baileys.fetchLatestBaileysVersion();

log(`version: ${version.join(".")}`);

let solved = false;
const sock = makeWASocket({
	version,
	auth: state,
	syncFullHistory: true,
});

sock.ev.on("creds.update", () => { void saveCreds(); });

sock.ev.on("connection.update", (u: any) => {
	if (u.qr && !solved) {
		solved = true;
		log("QR received, sending pairing code...");
		sock.requestPairingCode(phone).then((code: string) => {
			log(`Pairing code sent to ${phone.slice(0,4)}...${phone.slice(-4)}`);
			log(`Code: ${code}`);
			log(`=> Go to WhatsApp > Linked Devices > Link a Device`);
			log(`=> Tap "Link with code" (or enter code manually)`);
			log(`=> Enter: ${code}`);
		}).catch((err: any) => {
			log(`Pairing code failed: ${err instanceof Error ? err.message : String(err)}`);
			solved = false;
		});
	}
	if (u.connection === "open") {
		log("PAIRED - device is now connected!");
		process.exit(0);
	}
	if (u.connection === "close") {
		const status = u.lastDisconnect?.error?.output?.statusCode;
		log(`Connection closed (status ${status ?? "?"})`);
	}
});

setTimeout(() => {
	log("Timed out after 5m");
	process.exit(1);
}, 300000);
