import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendDurable } from "./wire-outbox.ts";

const originalFetch = globalThis.fetch;
const roots: string[] = [];
afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function acceptTransport(): void {
	globalThis.fetch = Object.assign(async () =>
		new Response('{"status":"accepted","delivery":"dispatched"}', { status: 200 }),
		{ preconnect: originalFetch.preconnect },
	);
}

function makeRecordingBin(dir: string): { bin: string; argsLog: string } {
	const bin = join(dir, "wire");
	const argsLog = join(dir, "args.log");
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			"printf '%s\\n' \"$@\" >> " + JSON.stringify(argsLog),
			"printf '{\"type\":\"encrypted\",\"id\":\"fake-msg-%s\",\"from\":\"aaaa0001\",\"to\":\"bbbb0002\",\"ciphertext\":\"x\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"sig\":\"x\"}\\n' \"$$\"",
		].join("\n"),
	);
	chmodSync(bin, 0o700);
	return { bin, argsLog };
}

function newHome(): string {
	const home = mkdtempSync(join(tmpdir(), "wire-reply-status-"));
	roots.push(home);
	return home;
}

describe("sendDurable reply status", () => {
	test("an acknowledged reply passes --reply-status so the asker can distinguish it from the answer", async () => {
		const home = newHome();
		const { bin, argsLog } = makeRecordingBin(home);
		acceptTransport();
		const res = await sendDurable({
			from: "aaaa0001", to: "bbbb0002", message: "Received. I'm checking this now.",
			msgType: "reply", replyTo: "req-1", replyStatus: "acknowledged",
			relay: "http://127.0.0.1:9741", home, wireBin: bin,
		});
		expect(res.state).toBe("transport_delivered");
		const args = readFileSync(argsLog, "utf8").split("\n");
		expect(args.indexOf("--reply-to")).toBeGreaterThan(-1);
		expect(args[args.indexOf("--reply-to") + 1]).toBe("req-1");
		expect(args.indexOf("--reply-status")).toBeGreaterThan(-1);
		expect(args[args.indexOf("--reply-status") + 1]).toBe("acknowledged");
	});

	test("a reply without a status sends no --reply-status flag", async () => {
		const home = newHome();
		const { bin, argsLog } = makeRecordingBin(home);
		acceptTransport();
		await sendDurable({
			from: "aaaa0001", to: "bbbb0002", message: "391",
			msgType: "reply", replyTo: "req-1",
			relay: "http://127.0.0.1:9741", home, wireBin: bin,
		});
		expect(readFileSync(argsLog, "utf8")).not.toContain("--reply-status");
	});

	test("a status on a non-reply message is ignored", async () => {
		const home = newHome();
		const { bin, argsLog } = makeRecordingBin(home);
		acceptTransport();
		await sendDurable({
			from: "aaaa0001", to: "bbbb0002", message: "hi", msgType: "ask",
			replyStatus: "completed", relay: "http://127.0.0.1:9741", home, wireBin: bin,
		});
		expect(readFileSync(argsLog, "utf8")).not.toContain("--reply-status");
	});
});
