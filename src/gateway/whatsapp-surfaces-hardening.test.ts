import { Database } from "bun:sqlite";
import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayCore } from "./core.ts";
import { runIMessage } from "./imessage.ts";
import { exactHandle, MAX_COMMAND_BYTES, MAX_STATE_BYTES, safeJson } from "./security.ts";
import { loadLedger, saveLedger, trySpend } from "./whatsapp-credits.ts";
import { loadCustomers, refundMonthly, saveCustomers, trySpendMonthly, upsertCustomer } from "./whatsapp-customers.ts";
import { maybeHandleFreeImage, parseFreeImageCommand, takeHourlyQuota } from "./whatsapp-free-image.ts";
import { readBoundedMediaStream, validAttachmentLength } from "./whatsapp-image.ts";
import { archiveKey, loadArchive, outboxContent, runWhatsAppPersonal, shouldProcess, type WASocket } from "./whatsapp-personal.ts";
import { loadPaused, savePaused } from "./whatsapp-util.ts";

const jid = "15551234567@s.whatsapp.net";
const day = "2026-11-25";
const month = "2026-11";
function fixture(run: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "wa-surfaces-"));
	try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const spoof of [
	"15551234567:1@s.whatsapp.net", "15551234567@s.whatsapp.net.evil", "x15551234567@s.whatsapp.net",
	"15551234567@lid", "15551234567@s.whatsapp.net\n", "15551234567@s.whatsapp.net\u0000",
	" 15551234567@s.whatsapp.net", "15551234567@g.us", "15551234567@s.whatsapp.net@evil",
]) {
	test("allowlist rejects " + JSON.stringify(spoof), () => {
		expect(shouldProcess({ key: { remoteJid: spoof, id: "m", fromMe: false }, message: { conversation: "hello" } }, new Set([jid])).ok).toBe(false);
	});
}
test("exact allowlist match succeeds", () => {
	expect(shouldProcess({ key: { remoteJid: jid, id: "m", fromMe: false }, message: { conversation: "hello" } }, new Set([jid])).ok).toBe(true);
});
test("self sent inbound is excluded", () => {
	expect(shouldProcess({ key: { remoteJid: jid, id: "m", fromMe: true }, message: { conversation: "hello" } }, new Set([jid])).ok).toBe(false);
});
test("oversized command is refused", () => {
	expect(shouldProcess({ key: { remoteJid: jid, id: "m", fromMe: false }, message: { conversation: "x".repeat(MAX_COMMAND_BYTES + 1) } }, new Set([jid])).ok).toBe(false);
});
for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
	test("invalid daily limit " + String(value), () => {
		const ledger = { banned: new Set<string>(), usage: new Map() };
		expect(trySpend(ledger, jid, value, day).ok).toBe(false);
		expect(ledger.usage.size).toBe(0);
	});
	test("invalid daily counter " + String(value), () => {
		const ledger = { banned: new Set<string>(), usage: new Map([[jid, { day, used: value }]]) };
		expect(trySpend(ledger, jid, 10, day).ok).toBe(false);
	});
	test("invalid monthly counter " + String(value), () => fixture((dir) => {
		const reg = loadCustomers(join(dir, "missing"));
		upsertCustomer(reg, jid, { email: "a@example.com", tier: "pro", active: true, linkedAt: "2026-11-25T00:00:00Z" });
		reg.usage.set(jid, { month, used: value });
		expect(trySpendMonthly(reg, jid, month).ok).toBe(false);
		refundMonthly(reg, jid, month);
		expect(Object.is(reg.usage.get(jid)?.used, value)).toBe(true);
		expect(saveCustomers(join(dir, "customers"), reg)).toBe(false);
	}));
}
for (const payload of [
	'{"banned":[],"usage":{},"__proto__":{}}',
	'{"banned":[],"usage":{},"constructor":{}}',
	'{"banned":[],"usage":{},"prototype":{}}',
	'{"banned":["15551234567@s.whatsapp.net\\n"],"usage":{}}',
	'{"banned":[],"usage":{},"bad\\u0000key":0}',
	'{"banned":[],"usage":{"15551234567@s.whatsapp.net":{"day":"2026-11-25","used":true}}}',
	'{"banned":[],"usage":{"15551234567@s.whatsapp.net":{"day":"2026-11-25","used":1e999}}}',
]) {
	test("unsafe ledger refuses " + payload, () => fixture((dir) => {
		const path = join(dir, "ledger");
		writeFileSync(path, payload);
		expect(() => loadLedger(path)).toThrow();
	}));
}
for (const kind of ["fifo", "symlink", "dangling", "oversized"]) {
	test("state and attachment refuse " + kind, () => fixture((dir) => {
		const path = join(dir, "bad");
		const target = join(dir, "target");
		if (kind === "fifo") expect(spawnSync("mkfifo", [path], { timeout: 2000 }).status).toBe(0);
		else if (kind === "symlink" || kind === "dangling") {
			if (kind === "symlink") writeFileSync(target, "{}");
			symlinkSync(target, path);
		} else {
			writeFileSync(path, "");
			truncateSync(path, MAX_STATE_BYTES + 1);
		}
		expect(() => loadLedger(path)).toThrow();
		expect(() => loadCustomers(path)).toThrow();
		expect(() => loadPaused(path)).toThrow();
		expect(savePaused(path, new Set([jid]))).toBe(false);
		expect(() => outboxContent({ jid, path })).toThrow();
	}));
}
test("sibling alias roundtrips private ledger", () => fixture((dir) => {
	mkdirSync(join(dir, ".nakata"));
	symlinkSync(".nakata", join(dir, ".svelka"));
	const path = join(dir, ".svelka", "ledger");
	const ledger = loadLedger(path);
	expect(trySpend(ledger, jid, 10, day)).toEqual({ ok: true, remaining: 9 });
	expect(saveLedger(path, ledger)).toBe(true);
	expect(loadLedger(join(dir, ".nakata", "ledger")).usage.get(jid)?.used).toBe(1);
	expect(statSync(join(dir, ".nakata", "ledger")).mode & 0o777).toBe(0o600);
}));
test("foreign alias refuses", () => fixture((dir) => {
	mkdirSync(join(dir, "other"));
	symlinkSync("other", join(dir, ".svelka"));
	expect(() => loadLedger(join(dir, ".svelka", "ledger"))).toThrow();
}));
for (const handle of [" +15551234567", "+15551234567\n", "+15551234567:2", "me@example.com\u0000", "me@example.com@", "me@example.com "]) {
	test("handle rejects " + JSON.stringify(handle), () => expect(exactHandle(handle)).toBeNull());
}
test("handle exact case normalization", () => expect(exactHandle("Me@Example.COM")).toBe("me@example.com"));
test("non-finite JSON number refuses", () => expect(() => safeJson('{"n":1e999}')).toThrow());
test("free image command size bounded", () => expect(parseFreeImageCommand("/img " + "x".repeat(MAX_COMMAND_BYTES))).toBeNull());
test("free image invalid recipient is not sent", async () => {
	let sends = 0;
	expect(await maybeHandleFreeImage({ sendMessage: async () => { sends++; } }, "/img studio", jid + "\n", { log: () => {} })).toBe(false);
	expect(sends).toBe(0);
});
test("iMessage rejects oversized batch without dispatch", async () => {
	let calls = 0;
	const core = { handle: async () => { calls++; throw new Error("unexpected"); } } as unknown as GatewayCore;
	const daemon = await runIMessage(core, { profile: "test", allowFrom: ["+15551234567"] }, {
		pollMs: 10000,
		pausedPath: join(tmpdir(), "wa-hardening-" + crypto.randomUUID()),
		poll: async () => Array.from({ length: 51 }, (_, i) => ({ rowid: i + 1, text: "hello", handle: "+15551234567", isFromMe: false })),
	});
	daemon.stop();
	expect(calls).toBe(0);
});

for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
 test("invalid free image quota count " + String(value), () => {
  const windows = new Map([[jid, { hour: 1, used: value }]]);
  expect(takeHourlyQuota(windows, jid, 3_600_000)).toBe(false);
  expect(Object.is(windows.get(jid)?.used, value)).toBe(true);
 });
 test("invalid free image quota timestamp " + String(value), () => {
  const windows = new Map();
  expect(takeHourlyQuota(windows, jid, value)).toBe(false);
  expect(windows.size).toBe(0);
 });
}
test("free quota caps, rolls over, and rejects clock rollback", () => {
 const windows = new Map();
 expect(takeHourlyQuota(windows, jid, 3_600_000, 2)).toBe(true);
 expect(takeHourlyQuota(windows, jid, 3_600_000, 2)).toBe(true);
 expect(takeHourlyQuota(windows, jid, 3_600_000, 2)).toBe(false);
 expect(takeHourlyQuota(windows, jid, 0, 2)).toBe(false);
 expect(takeHourlyQuota(windows, jid, 7_200_000, 2)).toBe(true);
});
for (const value of [true, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_STATE_BYTES + 1, "100\n", "2e3", { low: 10, high: 1, unsigned: true }]) {
 test("invalid attachment size " + String(value), () => expect(validAttachmentLength(value)).toBe(false));
}
test("valid protobuf attachment size", () => expect(validAttachmentLength({ low: 1024, high: 0, unsigned: true })).toBe(true));
test("stream bytes beyond cap are refused and destroyed", async () => {
 const stream = Readable.from([Buffer.alloc(MAX_STATE_BYTES), Buffer.from([1])]);
 await expect(readBoundedMediaStream(stream, new AbortController().signal)).rejects.toThrow("oversized");
 expect(stream.destroyed).toBe(true);
});
test("stream accepts bounded binary payload", async () => {
 const stream = Readable.from([Buffer.from([0, 1, 2]), Buffer.from([3])]);
 expect(await readBoundedMediaStream(stream, new AbortController().signal)).toEqual(Buffer.from([0, 1, 2, 3]));
 expect(stream.destroyed).toBe(true);
});
test("pre-aborted media stream is destroyed", async () => {
 const stream = Readable.from([Buffer.from([1])]);
 const controller = new AbortController();
 controller.abort();
 await expect(readBoundedMediaStream(stream, controller.signal)).rejects.toThrow("timeout");
 expect(stream.destroyed).toBe(true);
});
test("legacy archive composite key is migrated without accepting arbitrary controls", () => fixture((dir) => {
 const path = join(dir, "ledger");
 writeFileSync(path, JSON.stringify({ [jid + "\nmessage"]: { jid, text: "test", ts: 1, fromMe: false } }));
 expect(() => safeJson(JSON.stringify({ [jid + "\nmessage"]: {} }))).toThrow();
 expect(loadArchive(path).get(archiveKey(jid, "message"))?.text).toBe("test");
}));
test("production iMessage read-only SQLite poll uses isolated fixture", async () => {
 const dir = mkdtempSync(join(tmpdir(), "wa-sqlite-"));
 try {
  const dbPath = join(dir, "chat.db");
  const db = new Database(dbPath);
  db.run("CREATE TABLE handle (id TEXT); CREATE TABLE message (text TEXT, handle_id INTEGER, is_from_me INTEGER, service TEXT, is_system_message INTEGER, item_type INTEGER)");
  db.run("INSERT INTO handle VALUES ('+15551234567')");
  db.run("INSERT INTO message VALUES ('hello',1,0,'iMessage',0,0)");
  db.close();
  const sent: string[] = [];
  const core = { handle: async () => ({ ok: true, result: "reply" }) } as unknown as GatewayCore;
  const daemon = await runIMessage(core, { profile: "test", dbPath, allowFrom: ["+15551234567"] }, {
   initialCursor: async () => 0, pollMs: 10000, pausedPath: join(dir, "paused"),
   send: async (_to, text) => { sent.push(text); },
  });
  daemon.stop();
  expect(sent).toEqual(["reply"]);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("bot echo before send completion cannot execute self-chat command", async () => {
 const dir = mkdtempSync(join(tmpdir(), "wa-self-loop-"));
 try {
  const handlers: Record<string, (value: unknown) => unknown> = {};
  let turns = 0;
  const sock = {
   user: { id: "15551234567:1@s.whatsapp.net" },
   ev: { on: (event: string, callback: (value: unknown) => unknown) => { handlers[event] = callback; } },
   sendMessage: async (to: string, _content: unknown, options: { messageId: string }) => {
    await handlers["messages.upsert"]?.({ type: "notify", messages: [{ key: { remoteJid: to, id: options.messageId, fromMe: true }, message: { conversation: "stop agent" } }] });
    return { key: { id: options.messageId } };
   },
  } as unknown as WASocket;
  const core = { handle: async () => { turns++; return { ok: true, result: "stop agent" }; } } as unknown as GatewayCore;
  await runWhatsAppPersonal(core, { profile: "test", authDir: dir, allowFrom: [jid] }, { socketFactory: async () => ({ sock, saveCreds: async () => {} }) });
  await handlers["messages.upsert"]?.({ type: "notify", messages: [{ key: { remoteJid: jid, id: "owner-command", fromMe: true }, message: { conversation: "hello" } }] });
  expect(turns).toBe(1);
  expect(loadPaused(join(dir, "paused.json")).size).toBe(0);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});
