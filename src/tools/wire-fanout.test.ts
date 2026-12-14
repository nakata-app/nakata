import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendThreadMarker, fanoutSend, parseThreadMarker } from "./wire-fanout.ts";
import { registerLogicalPeerSession } from "./wire-logical-peer.ts";
import { listThreadMessages, readThread } from "./wire-message-ledger.ts";

const originalFetch = globalThis.fetch;
beforeEach(() => {
	globalThis.fetch = Object.assign(async () =>
		new Response('{"status":"accepted","delivery":"dispatched"}', { status: 200 }),
		{ preconnect: originalFetch.preconnect },
	);
});
afterEach(() => { globalThis.fetch = originalFetch; });

function makeFakeBin(dir: string): string {
	const bin = join(dir, "wire");
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			'if [ "$1" = "send" ]; then',
			'  echo "{\\"type\\":\\"encrypted\\",\\"id\\":\\"fake-$$-$(date +%s%N)-$RANDOM\\",\\"from\\":\\"$5\\",\\"to\\":\\"$7\\",\\"ciphertext\\":\\"x\\",\\"timestamp\\":\\"2026-01-01T00:00:00Z\\",\\"sig\\":\\"x\\"}"',
			"  exit 0",
			"fi",
			"exit 1",
		].join("\n"),
	);
	chmodSync(bin, 0o700);
	return bin;
}

describe("thread marker (backward-compatible text-suffix correlation)", () => {
	test("appendThreadMarker then parseThreadMarker round-trips the exact original text and thread id", () => {
		const tagged = appendThreadMarker("Investigate the failing model picker.", "thread-abc-123");
		const parsed = parseThreadMarker(tagged);
		expect(parsed.text).toBe("Investigate the failing model picker.");
		expect(parsed.threadId).toBe("thread-abc-123");
	});

	test("a message with NO marker (plain 1:1 send) parses with threadId null and text unchanged", () => {
		const parsed = parseThreadMarker("just a normal ask, no thread");
		expect(parsed.threadId).toBeNull();
		expect(parsed.text).toBe("just a normal ask, no thread");
	});
});

describe("fanoutSend", () => {
	test("delivers independently to EVERY live session of a logical peer, all under ONE shared thread", async () => {
		const home = mkdtempSync(join(tmpdir(), "wire-fanout-"));
		registerLogicalPeerSession("B-logical", "sess-b1", "ws://127.0.0.1:9741", { pid: process.pid, home });
		registerLogicalPeerSession("B-logical", "sess-b2", "ws://127.0.0.1:9741", { pid: process.pid, home });
		const wireBin = makeFakeBin(home);

		const result = await fanoutSend({
			from: "aaaa0001",
			to: "B-logical",
			message: "investigate the failing model picker",
			objective: "investigate model picker regression",
			home,
			wireBin,
		});

		expect(result.recipients.map((r) => r.sessionId).sort()).toEqual(["sess-b1", "sess-b2"]);
		for (const r of result.recipients) {
			expect(r.send.state).toBe("transport_delivered");
		}
		// Independent delivery records: two distinct message ids in the ledger.
		const messages = listThreadMessages(result.threadId, home);
		expect(messages.length).toBe(2);
		expect(new Set(messages.map((m) => m.id)).size).toBe(2);
		expect(messages.map((m) => m.to).sort()).toEqual(["sess-b1", "sess-b2"]);

		const thread = readThread(result.threadId, home);
		expect(thread?.objective).toBe("investigate model picker regression");
		expect(thread?.participants.sort()).toEqual(["aaaa0001", "sess-b1", "sess-b2"].sort());
		expect(thread?.resolved).toBe(false);
	});

	test("falls back to a single direct hex-id recipient when the logical peer has NO live sessions registered", async () => {
		const home = mkdtempSync(join(tmpdir(), "wire-fanout-"));
		const wireBin = makeFakeBin(home);

		const result = await fanoutSend({
			from: "aaaa0001",
			to: "deadbeef01",
			message: "hi",
			objective: "1:1 ask",
			home,
			wireBin,
		});

		expect(result.recipients.length).toBe(1);
		expect(result.recipients[0]!.sessionId).toBe("deadbeef01");
	});

	test("a dead (pid-pruned) session under the logical peer is excluded from fan-out", async () => {
		const home = mkdtempSync(join(tmpdir(), "wire-fanout-"));
		registerLogicalPeerSession("B-logical", "sess-alive", "ws://127.0.0.1:9741", { pid: process.pid, home });
		registerLogicalPeerSession("B-logical", "sess-dead", "ws://127.0.0.1:9741", { pid: 999_999, home });
		const wireBin = makeFakeBin(home);

		const result = await fanoutSend({
			from: "aaaa0001",
			to: "B-logical",
			message: "hi",
			objective: "check",
			home,
			wireBin,
		});

		expect(result.recipients.map((r) => r.sessionId)).toEqual(["sess-alive"]);
	});
});
