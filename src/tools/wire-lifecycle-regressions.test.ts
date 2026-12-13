import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimReplyOwnership, ensureMessage, readMessage, recordMessage, advanceOwnedMessage, ensureThread, readThread } from "./wire-message-ledger.ts";
import { sendDurable, resumeUnresolvedOutbox } from "./wire-outbox.ts";
import { setPendingWireReplyTo, takeWireReplyTargets } from "./wire-listener-singleton.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function planTransport(plan: string[]): void {
	const remaining = [...plan];
	globalThis.fetch = Object.assign(async () => {
		const result = remaining.shift() ?? "offline";
		if (result === "offline") {
			return new Response('{"status":"rejected","error":"peer offline","retryable":true}', { status: 503 });
		}
		return new Response('{"status":"accepted","delivery":"dispatched"}', { status: 200 });
	}, { preconnect: originalFetch.preconnect });
}

test("bitmiş mesaja yeniden cevap sahipliği verilmez", () => {
	const home = mkdtempSync(join(tmpdir(), "wire-terminal-"));
	const message = ensureMessage({ id: "m", threadId: "t", from: "a", to: "b", kind: "ask", text: "iş" }, home);
	recordMessage({ ...message, state: "answered" }, home);
	expect(claimReplyOwnership("m", "b", process.pid, home).claimed).toBe(false);
	expect(readMessage("m", home)?.state).toBe("answered");
});

test("16 ayrı süreç aynı mesaj için yalnız tek cevap sahibi seçer", async () => {
	const home = mkdtempSync(join(tmpdir(), "wire-race-"));
	const source = `import {ensureMessage,claimReplyOwnership} from ${JSON.stringify(join(import.meta.dir, "wire-message-ledger.ts"))}; const h=${JSON.stringify(home)}; ensureMessage({id:"m",threadId:"t",from:"a",to:"b",kind:"ask",text:"iş"},h); console.log(JSON.stringify(claimReplyOwnership("m",String(process.pid),${process.pid},h)));`;
	const children = Array.from({ length: 16 }, () => Bun.spawn([process.execPath, "-e", source], { stdout: "pipe", stderr: "pipe" }));
	const results = await Promise.all(children.map(async (child) => {
		const text = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		return JSON.parse(text);
	}));
	expect(results.filter((r) => r.claimed)).toHaveLength(1);
	expect(readMessage("m", home)?.replyOwnerSession).toBe(results.find((r) => r.claimed).message.replyOwnerSession);
});

test("ACK işi bitirmez; teslim edilemeyen gerçek yanıt yeniden gönderilince tamamlanır", async () => {
	const home = mkdtempSync(join(tmpdir(), "wire-answer-"));
	ensureThread("t", "iş", "a", ["a", "b"], home);
	ensureMessage({ id: "t", threadId: "t", from: "a", to: "b", kind: "ask", text: "iş" }, home);
	claimReplyOwnership("t", "b", process.pid, home, 300_000, "transport-id");
	advanceOwnedMessage("t", "b", "working", home);
	const wireBin = join(home, "wire");
	writeFileSync(wireBin, [
		"#!/bin/sh",
		// Native Wire contract: `send --emit-only` works, `post` does not exist, so
		// delivery goes through the relay's HTTP /send surface (planTransport).
		'if [ "$1" = "post" ]; then echo "error: unrecognized subcommand" >&2; exit 2; fi',
		'echo "{\\"id\\":\\"reply-$$\\",\\"from\\":\\"b\\",\\"to\\":\\"a\\"}"',
	].join("\n"));
	chmodSync(wireBin, 0o700);
	const args = { from: "b", to: "a", replyTo: "transport-id", msgType: "reply" as const, home, wireBin, relay: "http://127.0.0.1:9741", maxAttempts: 1 };
	planTransport(["ok", "offline"]);
	await sendDurable({ ...args, message: "Received. I" + String.fromCharCode(39) + "m checking this now." });
	expect(readMessage("t", home)?.state).toBe("working");
	expect((await sendDurable({ ...args, message: "gerçek sonuç" })).state).toBe("queued");
	expect(readMessage("t", home)?.state).toBe("working");
	planTransport(["ok"]);
	// Resume with the same binary/transport contract that journaled the record.
	await resumeUnresolvedOutbox(home, { maxAttempts: 1, wireBin });
	expect(readMessage("t", home)?.state).toBe("answered");
	expect(readThread("t", home)?.resolved).toBe(true);
		expect(advanceOwnedMessage("t", "b", "agent_acknowledged", home)).toBe(false);
});

test("32 üzerindeki cevap hedefleri sessizce düşürülmez", () => {
	takeWireReplyTargets();
	for (let i = 0; i < 40; i++) setPendingWireReplyTo({ to: "a", correlationId: String(i) });
	expect(takeWireReplyTargets()).toHaveLength(40);
});

test("ölen cevap sahibinin süresi dolmadan sahiplik kurtarılır", async () => {
	const home = mkdtempSync(join(tmpdir(), "wire-dead-owner-"));
	ensureMessage({ id: "m", threadId: "t", from: "a", to: "b", kind: "ask", text: "iş" }, home);
	const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
	await child.exited;
	claimReplyOwnership("m", "dead", child.pid, home);
	expect(claimReplyOwnership("m", "alive", process.pid, home).claimed).toBe(true);
});
