import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryClaimReply } from "./wire-listener-singleton.ts";
import { appendThreadMarker } from "./wire-fanout.ts";
import { readMessage } from "./wire-message-ledger.ts";
import type { WireMessage } from "./wire-listener.ts";

function home(): string {
	return mkdtempSync(join(tmpdir(), "wire-claim-"));
}

function ask(overrides: Partial<WireMessage> = {}): WireMessage {
	return { kind: "ask", from: "aaaa0001", id: "msg-1", text: "check why X is failing", ...overrides };
}

describe("tryClaimReply: production reply-ownership wiring", () => {
	test("a plain 1:1 ask (no thread marker) is claimed and returns true (proceed to wake)", () => {
		const h = home();
		const won = tryClaimReply(ask(), "sess-A", { home: h });
		expect(won).toBe(true);
	});

	test("the SAME message id claimed twice by two DIFFERENT sessions: only the first proceeds", () => {
		const h = home();
		const m = ask();
		const first = tryClaimReply(m, "sess-A", { home: h });
		const second = tryClaimReply(m, "sess-B", { home: h });
		expect(first).toBe(true);
		expect(second).toBe(false);
	});

	test("a fan-out message (thread marker present): only ONE of several sessions racing on the SAME thread proceeds", () => {
		const h = home();
		const tagged = appendThreadMarker("investigate the failing model picker", "thread-xyz");
		const toB1 = ask({ id: "msg-b1", text: tagged });
		const toB2 = ask({ id: "msg-b2", text: tagged }); // distinct per-recipient message id, SAME thread marker

		const b1Won = tryClaimReply(toB1, "sess-b1", { home: h });
		const b2Won = tryClaimReply(toB2, "sess-b2", { home: h });
		expect(b1Won).toBe(true);
		expect(b2Won).toBe(false);

		// Ledger reflects b1 as the reply owner of the shared thread key.
		const owner = readMessage("thread-xyz", h);
		expect(owner?.replyOwnerSession).toBe("sess-b1");
	});

	test("the claimed message's ledger text has the thread marker STRIPPED (clean display text)", () => {
		const h = home();
		const tagged = appendThreadMarker("investigate the failing model picker", "thread-clean");
		tryClaimReply(ask({ id: "msg-1", text: tagged }), "sess-A", { home: h });
		const record = readMessage("thread-clean", h);
		expect(record?.text).toBe("investigate the failing model picker");
	});

	test("winning a claim advances the ledger state to agent_acknowledged", () => {
		const h = home();
		tryClaimReply(ask(), "sess-A", { home: h });
		const record = readMessage("msg-1", h);
		expect(record?.state).toBe("agent_acknowledged");
	});

	test("a losing claim does NOT overwrite the winner's ledger state", () => {
		const h = home();
		const m = ask();
		tryClaimReply(m, "sess-A", { home: h });
		tryClaimReply(m, "sess-B", { home: h });
		const record = readMessage("msg-1", h);
		expect(record?.replyOwnerSession).toBe("sess-A");
		expect(record?.state).toBe("agent_acknowledged");
	});
});

test("ledger failure is explicit and cannot silently authorize execution", () => {
 expect(() => tryClaimReply(ask(), "sess-A", { home: "/dev/null/not-a-directory" })).toThrow("Wire reply ownership failed");
});
