#!/usr/bin/env bun
// Smoke: paying-customer inbound gate in the WhatsApp daemon.
// Proves the security-critical routing with a fake socket + fake runner:
//   - an UNREGISTERED number never reaches image generation and never the agent
//   - a REGISTERED customer gets image generation only (agent is never run)
//   - a customer's plain message gets a cooldowned help nudge, not the agent
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayCore } from "../src/gateway/core.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import type { GatewayRunner, WhatsAppPersonalConfig } from "../src/gateway/types.ts";
import type { CustomerRegistry } from "../src/gateway/whatsapp-customers.ts";
import { saveCustomers, upsertCustomer } from "../src/gateway/whatsapp-customers.ts";
import type { WAMessage, WASocket } from "../src/gateway/whatsapp-personal.ts";
import { runWhatsAppPersonal } from "../src/gateway/whatsapp-personal.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const root = join(tmpdir(), `svelka-wa-custgate-${process.pid}-${Date.now()}`);
mkdirSync(root, { recursive: true });

function fakeRunner(): GatewayRunner & { calls: number } {
	const state = { calls: 0 };
	return {
		get calls() { return state.calls; },
		async run(_profile, text, sessionId) {
			state.calls++;
			return { ok: true, result: `reply:${text}`, sessionId: sessionId ?? "s" };
		},
	} as GatewayRunner & { calls: number };
}

function fakeSocket(): {
	sock: WASocket;
	sent: Array<{ jid: string; text: string }>;
	emitUpsert: (u: { type: string; messages: WAMessage[] }) => Promise<void>;
	emitConnection: (u: unknown) => void;
} {
	const handlers: Record<string, ((u: unknown) => unknown) | undefined> = {};
	const sent: Array<{ jid: string; text: string }> = [];
	const sock: WASocket = {
		ev: { on: (event: string, cb: (...a: unknown[]) => unknown) => { handlers[event] = cb; } } as WASocket["ev"],
		async sendMessage(jid, content) {
			sent.push({ jid, text: (content as { text?: string }).text ?? "" });
			return { key: { id: `bot-${sent.length}` } };
		},
	};
	return {
		sock,
		sent,
		emitUpsert: async (u) => { await handlers["messages.upsert"]?.(u); },
		emitConnection: (u) => { handlers["connection.update"]?.(u); },
	};
}

function textMsg(jid: string, id: string, text: string): WAMessage {
	return { key: { remoteJid: jid, fromMe: false, id }, message: { conversation: text } };
}

const OWNER = "905550000000@s.whatsapp.net";
const CUSTOMER = "905551112233@s.whatsapp.net";
const CUSTOMER2 = "905552223344@s.whatsapp.net";
const STRANGER = "905559998877@s.whatsapp.net";

async function main(): Promise<void> {
	const customersPath = join(root, "customers.json");
	const reg: CustomerRegistry = { byJid: new Map(), usage: new Map() };
	upsertCustomer(reg, CUSTOMER, { email: "c@x.com", tier: "pro", active: true, linkedAt: "2026-07-22" });
	upsertCustomer(reg, CUSTOMER2, { email: "c2@x.com", tier: "pro", active: true, linkedAt: "2026-07-22" });
	saveCustomers(customersPath, reg);

	const runner = fakeRunner();
	const core = new GatewayCore(new GatewayStore(join(root, "s.json")), runner);
	const config: WhatsAppPersonalConfig = { profile: "coder", authDir: join(root, "auth"), allowFrom: [OWNER] };
	const fake = fakeSocket();

	// Count free-image invocations and which jid triggered them.
	const freeCalls: string[] = [];
	const alarms: string[] = [];
	await runWhatsAppPersonal(core, config, {
		socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }),
		customersPath,
		onAlarm: (reason) => alarms.push(reason),
		handleFreeImage: async (_sock, text, jid) => {
			if (/^\/img(\s|$)/i.test((text ?? "").trim())) { freeCalls.push(jid); return true; }
			return false;
		},
	});

	// 1) Unregistered stranger sends "/img": dropped before image gen, no agent.
	await fake.emitUpsert({ type: "notify", messages: [textMsg(STRANGER, "s1", "/img red fox")] });
	check("stranger /img never reaches image gen", !freeCalls.includes(STRANGER));
	check("stranger triggers no reply", fake.sent.length === 0);
	check("stranger never runs the agent", runner.calls === 0);

	// 2) Registered customer sends "/img": image gen runs, agent never runs.
	await fake.emitUpsert({ type: "notify", messages: [textMsg(CUSTOMER, "c1", "/img red fox")] });
	check("customer /img reaches image gen", freeCalls.includes(CUSTOMER));
	check("customer /img does NOT run the agent", runner.calls === 0);

	// 3) Registered customer sends plain text: help nudge once, still no agent.
	await fake.emitUpsert({ type: "notify", messages: [textMsg(CUSTOMER, "c2", "merhaba")] });
	const helpSends = fake.sent.filter((s) => s.jid === CUSTOMER && s.text.includes("/img"));
	check("customer plain text gets a help nudge", helpSends.length === 1);
	check("customer plain text does NOT run the agent", runner.calls === 0);

	// 4) Cooldown: a second plain text does not send a second nudge.
	await fake.emitUpsert({ type: "notify", messages: [textMsg(CUSTOMER, "c3", "selam")] });
	const helpSends2 = fake.sent.filter((s) => s.jid === CUSTOMER && s.text.includes("/img"));
	check("help nudge is cooldowned (no second send)", helpSends2.length === 1);
	check("agent still never ran for any customer message", runner.calls === 0);

	// 5) Free /img is capped per customer per hour (shared-backend protection).
	for (let i = 0; i < 35; i++) {
		await fake.emitUpsert({ type: "notify", messages: [textMsg(CUSTOMER2, `r${i}`, "/img cat")] });
	}
	const cust2FreeCalls = freeCalls.filter((j) => j === CUSTOMER2).length;
	check("free /img capped at 30/hour per customer", cust2FreeCalls === 30);
	check("customer2 never ran the agent", runner.calls === 0);

	// 6) Ban/logout alarm: a 401 close alarms out-of-band; a transient close not.
	fake.emitConnection({ connection: "close", lastDisconnect: { error: { output: { statusCode: 515 } } } });
	check("transient close (515) does NOT alarm", alarms.length === 0);
	fake.emitConnection({ connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
	check("logout/ban (401) raises exactly one alarm", alarms.length === 1);

	rmSync(root, { recursive: true, force: true });
	console.error(`\nwhatsapp-customer-gate: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

void main();
