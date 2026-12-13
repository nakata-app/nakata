#!/usr/bin/env bun
// Smoke: automatic customer linking in the daemon (sync pull + code verify).
// Fake socket + fake runner + mock fetch prove the end-to-end routing:
//   - a startup pull registers the worker's customers (they can then /img)
//   - an unregistered number redeeming a VALID code is linked + greeted
//   - an INVALID code gets a rejection; ordinary text stays silent
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayCore } from "../src/gateway/core.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import type { GatewayRunner, WhatsAppPersonalConfig } from "../src/gateway/types.ts";
import type { WAMessage, WASocket } from "../src/gateway/whatsapp-personal.ts";
import { runWhatsAppPersonal } from "../src/gateway/whatsapp-personal.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const root = join(tmpdir(), `svelka-wa-link-${process.pid}-${Date.now()}`);
mkdirSync(root, { recursive: true });

function fakeRunner(): GatewayRunner & { calls: number } {
	const s = { calls: 0 };
	return { get calls() { return s.calls; }, async run(_p, t, id) { s.calls++; return { ok: true, result: `r:${t}`, sessionId: id ?? "s" }; } } as GatewayRunner & { calls: number };
}

function fakeSocket() {
	const handlers: Record<string, ((u: unknown) => unknown) | undefined> = {};
	const sent: Array<{ jid: string; text: string }> = [];
	const sock: WASocket = {
		ev: { on: (e: string, cb: (...a: unknown[]) => unknown) => { handlers[e] = cb; } } as WASocket["ev"],
		async sendMessage(jid, content) { sent.push({ jid, text: (content as { text?: string }).text ?? "" }); return { key: { id: `bot-${sent.length}` } }; },
	};
	return { sock, sent, emitUpsert: async (u: { type: string; messages: WAMessage[] }) => { await handlers["messages.upsert"]?.(u); } };
}

function textMsg(jid: string, id: string, text: string): WAMessage {
	return { key: { remoteJid: jid, fromMe: false, id }, message: { conversation: text } };
}

const OWNER = "905550000000@s.whatsapp.net";
const SYNCED = "905551110001@s.whatsapp.net";  // arrives via the worker list
const NEWCUST = "905552220002@s.whatsapp.net"; // links via a valid code
const BADGUY = "905553330003@s.whatsapp.net";  // wrong code / stranger

const LIST_URL = "https://worker.test/list";
const VERIFY_URL = "https://worker.test/verify";

const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
	const u = String(url);
	if (u === LIST_URL) {
		return new Response(JSON.stringify({ customers: [{ jid: SYNCED, email: "s@x.com", tier: "team", active: true }] }), { status: 200 });
	}
	if (u === VERIFY_URL) {
		const body = JSON.parse(String(init?.body ?? "{}")) as { jid?: string; code?: string };
		if (body.code === "SVK-GOOD01") return new Response(JSON.stringify({ ok: true, email: "c@x.com", tier: "pro" }), { status: 200 });
		return new Response(JSON.stringify({ ok: false }), { status: 200 });
	}
	return new Response("nope", { status: 404 });
}) as unknown as typeof fetch;

async function main(): Promise<void> {
	const customersPath = join(root, "customers.json");
	const runner = fakeRunner();
	const core = new GatewayCore(new GatewayStore(join(root, "s.json")), runner);
	const config: WhatsAppPersonalConfig = {
		profile: "coder",
		authDir: join(root, "auth"),
		allowFrom: [OWNER],
		customerSync: { listUrl: LIST_URL, verifyUrl: VERIFY_URL, token: "t" },
	};
	const fake = fakeSocket();
	const freeCalls: string[] = [];
	await runWhatsAppPersonal(core, config, {
		socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }),
		customersPath,
		fetchImpl,
		syncIntervalMs: 0, // startup pull only, no timer
		handleFreeImage: async (_s, text, jid) => { if (/^\/img(\s|$)/i.test((text ?? "").trim())) { freeCalls.push(jid); return true; } return false; },
	});

	// Let the fire-and-forget startup pull settle.
	await new Promise((r) => setTimeout(r, 40));

	// 1) Startup pull registered the worker's customer → they can /img.
	await fake.emitUpsert({ type: "notify", messages: [textMsg(SYNCED, "s1", "/img sunset")] });
	check("synced customer can /img after startup pull", freeCalls.includes(SYNCED));
	check("synced customer never ran the agent", runner.calls === 0);

	// 2) Unregistered number redeems a VALID code → greeted + linked.
	await fake.emitUpsert({ type: "notify", messages: [textMsg(NEWCUST, "n1", "SVK-GOOD01")] });
	check("valid code gets a linked greeting", fake.sent.some((s) => s.jid === NEWCUST && s.text.startsWith("Connected")));
	await fake.emitUpsert({ type: "notify", messages: [textMsg(NEWCUST, "n2", "/img cat")] });
	check("linked customer can now /img", freeCalls.includes(NEWCUST));

	// 3) Invalid code → rejection; ordinary text → silent.
	await fake.emitUpsert({ type: "notify", messages: [textMsg(BADGUY, "b1", "SVK-ZZZ999")] });
	check("invalid code gets a rejection", fake.sent.some((s) => s.jid === BADGUY && s.text.includes("invalid")));
	const beforePlain = fake.sent.length;
	await fake.emitUpsert({ type: "notify", messages: [textMsg(BADGUY, "b2", "merhaba")] });
	check("ordinary stranger text stays silent", fake.sent.length === beforePlain);
	check("no stranger ever ran the agent", runner.calls === 0);

	rmSync(root, { recursive: true, force: true });
	console.error(`\nwhatsapp-link: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

void main();
