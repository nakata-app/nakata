#!/usr/bin/env bun
// Personal WhatsApp daemon entrypoint. Connects your own WhatsApp account as a
// linked device (scan the QR once), then routes allow-listed chats through the
// gateway. No Cloud API, no public webhook, no inbound port.

// Bun's native WebSocket doesn't implement the 'upgrade' event that Baileys
// needs to establish the WhatsApp WebSocket. Use the ws npm package instead.
import { WebSocket as WsWebSocket } from "ws";

globalThis.WebSocket = WsWebSocket as unknown as typeof globalThis.WebSocket;

import { loadGatewayConfig } from "../../src/gateway/config.ts";
import { GatewayCore } from "../../src/gateway/core.ts";
import { ProcessGatewayRunner } from "../../src/gateway/runner.ts";
import { GatewayStore } from "../../src/gateway/store.ts";
import {
	defaultSocketFactory,
	runWhatsAppPersonal,
} from "../../src/gateway/whatsapp-personal.ts";

const config = loadGatewayConfig();
if (!config.whatsappPersonal) {
	process.stderr.write(
		"nakata-whatsapp: no channels.whatsappPersonal in gateway config\n",
	);
	process.exit(1);
}
const personal = config.whatsappPersonal;

const store = new GatewayStore(config.statePath);
const core = new GatewayCore(store, new ProcessGatewayRunner(config.timeoutMs));
const log = (message: string): void => {
	process.stderr.write(`${message}\n`);
};

async function renderQr(qr: string): Promise<void> {
	try {
		const proc = Bun.spawn(["qrencode", "-t", "ANSIUTF8", "-o", "-", qr], {
			stdout: "inherit",
			stderr: "ignore",
		});
		await proc.exited;
	} catch {
		log(`whatsapp-personal: scan this pairing string in WhatsApp:\n${qr}`);
	}
}

let running = true;
process.once("SIGINT", () => {
	running = false;
	process.exit(0);
});
process.once("SIGTERM", () => {
	running = false;
	process.exit(0);
});

function connectOnce(): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const done = (reconnect: boolean): void => {
			if (settled) return;
			settled = true;
			resolve(reconnect);
		};
		runWhatsAppPersonal(core, personal, {
			socketFactory: defaultSocketFactory(personal),
			onQr: (qr) => void renderQr(qr),
			onClose: done,
			log,
		}).catch((err) => {
			log(`whatsapp-personal: fatal: ${err instanceof Error ? err.message : String(err)}`);
			done(false);
		});
	});
}

log(`whatsapp-personal: starting for profile '${personal.profile}' (${personal.allowFrom.length} allowed chats)`);
while (running) {
	const reconnect = await connectOnce();
	if (!reconnect || !running) break;
	log("whatsapp-personal: reconnecting in 2s");
	await new Promise((r) => setTimeout(r, 2000));
}
log("whatsapp-personal: stopped");
