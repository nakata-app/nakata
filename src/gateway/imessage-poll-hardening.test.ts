import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayCore } from "./core.ts";
import { runIMessage } from "./imessage.ts";

test("iMessage starts from the initialized high-water mark and processes the next row", async () => {
	const seenSince: number[] = [];
	const sent: Array<[string, string]> = [];
	const core = {
		handle: async () => ({
			ok: true,
			result: "reply",
			sessionId: "session",
			profile: "default",
			cached: false,
		}),
	} as unknown as GatewayCore;
	const daemon = await runIMessage(
		core,
		{
			profile: "default",
			allowFrom: ["+15551234567"],
			readOnly: false,
		},
		{
			pollMs: 10_000,
			initialCursor: async () => 100,
			poll: async (since) => {
				seenSince.push(since);
				return since === 100
					? [{ rowid: 101, text: "hello", handle: "+15551234567", isFromMe: false }]
					: [];
			},
			send: async (to, text) => {
				sent.push([to, text]);
			},
			pausedPath: `/tmp/svelka-imessage-test-${crypto.randomUUID()}.json`,
		},
	);
	daemon.stop();
	expect(seenSince).toEqual([100]);
	expect(sent).toEqual([["+15551234567", "reply"]]);
});

test("iMessage ignores fromMe rows even from an allow-listed handle", async () => {
	let handled = 0;
	const core = {
		handle: async () => {
			handled++;
			throw new Error("must not run");
		},
	} as unknown as GatewayCore;
	const daemon = await runIMessage(
		core,
		{ profile: "default", allowFrom: ["me@example.com"] },
		{
			pollMs: 10_000,
			poll: async () => [
				{ rowid: 1, text: "self", handle: "me@example.com", isFromMe: true },
			],
			pausedPath: `/tmp/svelka-imessage-self-${crypto.randomUUID()}.json`,
		},
	);
	daemon.stop();
	expect(handled).toBe(0);
});

test("iMessage real SQLite dbPath polls asynchronously without freezing the event loop and rejects symlinks/corrupt DBs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "imessage-real-db-"));
	try {
		const dbPath = join(dir, "chat.db");
		const init = spawnSync("/usr/bin/sqlite3", [
			dbPath,
			`CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
			 CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT, handle_id INTEGER, is_from_me INTEGER, service TEXT, is_system_message INTEGER, item_type INTEGER);
			 INSERT INTO handle (ROWID, id) VALUES (1, '+15551234567');
			 INSERT INTO message (ROWID, text, handle_id, is_from_me, service, is_system_message, item_type)
			 VALUES (10, 'old history', 1, 0, 'iMessage', 0, 0);`,
		]);
		expect(init.status).toBe(0);

		const handled: string[] = [];
		const core = {
			handle: async (req: { text: string }) => {
				handled.push(req.text);
				return { ok: true, result: "", sessionId: "s", profile: "default", cached: false };
			},
		} as unknown as GatewayCore;

		const daemon = await runIMessage(
			core,
			{ profile: "default", allowFrom: ["+15551234567"], dbPath, readOnly: true },
			{ pollMs: 500, pausedPath: join(dir, "paused.json") },
		);
		try {
			// Insert a new inbound row after startup high-water mark (ROWID=10)
			const ins = spawnSync("/usr/bin/sqlite3", [
				dbPath,
				"INSERT INTO message (ROWID, text, handle_id, is_from_me, service, is_system_message, item_type) VALUES (11, 'live async msg', 1, 0, 'iMessage', 0, 0);",
			]);
			expect(ins.status).toBe(0);

			const deadline = Date.now() + 2_000;
			while (handled.length === 0 && Date.now() < deadline) {
				await Bun.sleep(25);
			}
			expect(handled).toEqual(["live async msg"]);
		} finally {
			daemon.stop();
		}

		// Symlink database path must be rejected by security boundary
		const linkPath = join(dir, "chat-link.db");
		symlinkSync(dbPath, linkPath);
		await expect(
			runIMessage(
				core,
				{ profile: "default", allowFrom: ["+15551234567"], dbPath: linkPath, readOnly: true },
				{ pollMs: 500, pausedPath: join(dir, "paused2.json") },
			),
		).rejects.toThrow();

		// Corrupt database file must fail closed on initialCursor
		const corruptPath = join(dir, "corrupt.db");
		writeFileSync(corruptPath, "not a sqlite database");
		await expect(
			runIMessage(
				core,
				{ profile: "default", allowFrom: ["+15551234567"], dbPath: corruptPath, readOnly: true },
				{ pollMs: 500, pausedPath: join(dir, "paused3.json") },
			),
		).rejects.toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
