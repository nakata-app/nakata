import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayCore } from "./core.ts";
import {
	appendDeleted,
	archiveKey,
	isRevokeUpdate,
	loadArchive,
	recordInbound,
	resolveDeleted,
	runWhatsAppPersonal,
	saveArchive,
	type InboundArchive,
	type WAMessage,
	type WASocket,
} from "./whatsapp-personal.ts";

function msg(
	id: string | null,
	jid: string | null,
	text: string | null,
	fromMe = false,
): WAMessage {
	return {
		key: { id, remoteJid: jid, fromMe },
		message:
			text === null
				? null
				: { conversation: text, extendedTextMessage: null },
	};
}

test("recordInbound archives text by chat+id and skips textless or idless", () => {
	const archive: InboundArchive = new Map();
	expect(recordInbound(archive, msg("m1", "a@s.whatsapp.net", "hello"), 10)).toBe(
		true,
	);
	expect(archive.get(archiveKey("a@s.whatsapp.net", "m1"))?.text).toBe("hello");
	expect(recordInbound(archive, msg("m2", "a@s.whatsapp.net", null), 10)).toBe(
		false,
	);
	expect(recordInbound(archive, msg(null, "a@s.whatsapp.net", "x"), 10)).toBe(
		false,
	);
	expect(recordInbound(archive, msg("m3", null, "x"), 10)).toBe(false);
	expect(archive.size).toBe(1);
});

test("same id in two chats does not collide", () => {
	const archive: InboundArchive = new Map();
	recordInbound(archive, msg("m1", "a@s.whatsapp.net", "from-a"), 10);
	recordInbound(archive, msg("m1", "b@s.whatsapp.net", "from-b"), 10);
	expect(archive.get(archiveKey("a@s.whatsapp.net", "m1"))?.text).toBe("from-a");
	expect(archive.get(archiveKey("b@s.whatsapp.net", "m1"))?.text).toBe("from-b");
});

test("archive evicts oldest beyond the limit and caps text length", () => {
	const archive: InboundArchive = new Map();
	recordInbound(archive, msg("m1", "a@s.whatsapp.net", "old"), 2);
	recordInbound(archive, msg("m2", "a@s.whatsapp.net", "mid"), 2);
	recordInbound(archive, msg("m3", "a@s.whatsapp.net", "new"), 2);
	expect(archive.size).toBe(2);
	expect(archive.has(archiveKey("a@s.whatsapp.net", "m1"))).toBe(false);
	expect(recordInbound(archive, msg("m4", "a@s.whatsapp.net", "x".repeat(5000)), 10)).toBe(
		true,
	);
	expect(archive.get(archiveKey("a@s.whatsapp.net", "m4"))?.text.length).toBe(
		4000,
	);
});

test("resolveDeleted returns the text once, then consumes the entry", () => {
	const archive: InboundArchive = new Map();
	recordInbound(archive, msg("m1", "a@s.whatsapp.net", "secret", true), 10);
	const rec = resolveDeleted(archive, {
		id: "m1",
		remoteJid: "a@s.whatsapp.net",
	});
	expect(rec?.text).toBe("secret");
	expect(rec?.jid).toBe("a@s.whatsapp.net");
	expect(rec?.id).toBe("m1");
	expect(rec?.fromMe).toBe(true);
	expect(typeof rec?.ts).toBe("string");
	expect(archive.size).toBe(0);
	expect(
		resolveDeleted(archive, { id: "m1", remoteJid: "a@s.whatsapp.net" }),
	).toBeNull();
});

test("resolveDeleted misses unknown ids and keyless deletes", () => {
	const archive: InboundArchive = new Map();
	expect(resolveDeleted(archive, { id: "nope", remoteJid: "a@s.whatsapp.net" })).toBeNull();
	expect(resolveDeleted(archive, { id: null, remoteJid: "a@s.whatsapp.net" })).toBeNull();
	expect(resolveDeleted(archive, { id: "m1", remoteJid: null })).toBeNull();
});

test("archive save/load round-trips and appendDeleted writes JSONL", () => {
	const dir = mkdtempSync(join(tmpdir(), "wa-deletelog-"));
	try {
		const archive: InboundArchive = new Map();
		recordInbound(archive, msg("m1", "a@s.whatsapp.net", "keep me"), 10);
		saveArchive(join(dir, "inbound-archive.json"), archive);
		const reloaded = loadArchive(join(dir, "inbound-archive.json"));
		expect(reloaded.get(archiveKey("a@s.whatsapp.net", "m1"))?.text).toBe(
			"keep me",
		);
		expect(loadArchive(join(dir, "missing.json")).size).toBe(0);
		const rec = resolveDeleted(reloaded, {
			id: "m1",
			remoteJid: "a@s.whatsapp.net",
		});
		expect(rec).not.toBeNull();
		appendDeleted(join(dir, "deleted-messages.jsonl"), rec!);
		const lines = readFileSync(join(dir, "deleted-messages.jsonl"), "utf8")
			.trim()
			.split("\n");
		expect(lines.length).toBe(1);
		expect(JSON.parse(lines[0]).text).toBe("keep me");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isRevokeUpdate matches only the REVOKE stub", () => {
	expect(isRevokeUpdate({ messageStubType: 1 })).toBe(true);
	expect(isRevokeUpdate({ messageStubType: "REVOKE" })).toBe(true);
	expect(isRevokeUpdate({ messageStubType: 2 })).toBe(false);
	expect(isRevokeUpdate({ messageStubType: null })).toBe(false);
	expect(isRevokeUpdate({})).toBe(false);
});

test("delete-for-everyone flow: archive on arrival, resolve on revoke update", () => {
	const dir = mkdtempSync(join(tmpdir(), "wa-deletelog-e2e-"));
	try {
		const archive: InboundArchive = new Map();
		// Arrival (messages.upsert): someone sends text.
		expect(
			recordInbound(
				archive,
				msg("m9", "999@s.whatsapp.net", "sensitive info here"),
				100,
			),
		).toBe(true);
		// Revoke (messages.update with REVOKE stub, text already nulled).
		const updates = [
			{
				key: { id: "m9", remoteJid: "999@s.whatsapp.net", fromMe: false },
				update: { messageStubType: 1 },
			},
		];
	 const logged: string[] = [];
		for (const { key, update } of updates) {
			if (!isRevokeUpdate(update)) continue;
			const rec = resolveDeleted(archive, key);
			if (!rec) continue;
			appendDeleted(join(dir, "deleted-messages.jsonl"), rec);
			logged.push(rec.text);
		}
		expect(logged).toEqual(["sensitive info here"]);
		const lines = readFileSync(join(dir, "deleted-messages.jsonl"), "utf8")
			.trim()
			.split("\n");
		expect(lines.length).toBe(1);
		expect(JSON.parse(lines[0]).id).toBe("m9");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("socket events archive permitted inbound text and retain it after append failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "wa-deletelog-socket-"));
	try {
		const archivePath = join(dir, "inbound-archive.json");
		const deletesPath = join(dir, "missing", "deleted-messages.jsonl");
		const handlers: Record<string, (value: unknown) => void | Promise<void>> = {};
		const sock: WASocket = {
			ev: {
				on: (event, cb) => {
					handlers[event] = cb as (value: unknown) => void | Promise<void>;
				},
			} as WASocket["ev"],
			sendMessage: async () => ({}),
		};
		const core = {
			handle: async () => ({
				ok: true,
				result: "",
				sessionId: "test",
				profile: "test",
				cached: false,
			}),
		} as unknown as GatewayCore;
		const allowed = "allowed@s.whatsapp.net";
		const stranger = "stranger@s.whatsapp.net";
		await runWhatsAppPersonal(
			core,
			{ profile: "test", authDir: join(dir, "auth"), allowFrom: [allowed] },
			{
				socketFactory: async () => ({ sock, saveCreds: async () => {} }),
				archivePath,
				deletesPath,
			},
		);
		const emit = async (event: string, value: unknown): Promise<void> => {
			await handlers[event]?.(value);
		};
		await emit("messages.upsert", {
			type: "notify",
			messages: [msg("permitted", allowed, "keep this")],
		});
		await emit("messages.update", [
			{ key: { id: "permitted", remoteJid: allowed }, update: { messageStubType: 1 } },
		]);
		expect(loadArchive(archivePath).has(archiveKey(allowed, "permitted"))).toBe(true);

		mkdirSync(join(dir, "missing"));
		await emit("messages.update", [
			{ key: { id: "permitted", remoteJid: allowed }, update: { messageStubType: 1 } },
		]);
		expect(loadArchive(archivePath).has(archiveKey(allowed, "permitted"))).toBe(false);
		expect(JSON.parse(readFileSync(deletesPath, "utf8")).text).toBe("keep this");

		await emit("messages.upsert", {
			type: "notify",
			messages: [msg("stranger", stranger, "do not retain")],
		});
		await emit("messages.update", [
			{ key: { id: "stranger", remoteJid: stranger }, update: { messageStubType: 1 } },
		]);
		expect(readFileSync(deletesPath, "utf8").trim().split("\n")).toHaveLength(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
