import { expect, test } from "bun:test";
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
