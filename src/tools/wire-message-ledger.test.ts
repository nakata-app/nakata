import { describe, expect, test } from "bun:test";
import { mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	claimReplyOwnership,
	completeDeliveredReply,
	ensureThread,
	findOwnedRequest,
	leaseIsOpen,
	listThreadMessages,
	readMessage,
	readThread,
	recordMessage,
	releaseReplyOwnership,
	resolveThread,
	type LedgerMessage,
} from "./wire-message-ledger.ts";

function home(): string {
	return mkdtempSync(join(tmpdir(), "wire-ledger-"));
}

function baseMessage(overrides: Partial<LedgerMessage> = {}): LedgerMessage {
	const now = Date.now();
	return {
		id: "msg-1",
		threadId: "thread-1",
		from: "aaaa0001",
		to: "svelka",
		kind: "ask",
		text: "check the failing picker",
		state: "created",
		retryCount: 0,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

describe("thread lifecycle", () => {
	test("ensureThread creates then merges participants idempotently", () => {
		const h = home();
		const created = ensureThread("t1", "investigate bug", "aaaa0001", ["aaaa0001", "sess-a"], h);
		expect(created.resolved).toBe(false);
		expect(created.participants).toEqual(["aaaa0001", "sess-a"]);

		const merged = ensureThread("t1", "investigate bug", "aaaa0001", ["sess-b"], h);
		expect(merged.participants.sort()).toEqual(["aaaa0001", "sess-a", "sess-b"].sort());
		expect(readThread("t1", h)?.participants.length).toBe(3);
	});

	test("resolveThread marks the objective complete", () => {
		const h = home();
		ensureThread("t2", "verify claim", "aaaa0001", ["aaaa0001"], h);
		expect(readThread("t2", h)?.resolved).toBe(false);
		resolveThread("t2", h);
		expect(readThread("t2", h)?.resolved).toBe(true);
	});

	test("resolveThread on an unknown thread is a safe no-op", () => {
		const h = home();
		expect(() => resolveThread("never-existed", h)).not.toThrow();
	});
});

describe("message ledger", () => {
	test("recordMessage persists the FULL state, never a partial transition", () => {
		const h = home();
		recordMessage(baseMessage({ state: "transport_delivered" }), h);
		const read = readMessage("msg-1", h);
		expect(read?.state).toBe("transport_delivered");
		expect(read?.from).toBe("aaaa0001");
	});

	test("listThreadMessages returns only messages in that thread, oldest first", () => {
		const h = home();
		recordMessage(baseMessage({ id: "m1", threadId: "tA", createdAt: 100 }), h);
		recordMessage(baseMessage({ id: "m2", threadId: "tA", createdAt: 200 }), h);
		recordMessage(baseMessage({ id: "m3", threadId: "tB", createdAt: 50 }), h);
		const list = listThreadMessages("tA", h);
		expect(list.map((m) => m.id)).toEqual(["m1", "m2"]);
	});
});

describe("reply ownership lease: race-safe, recoverable ownership", () => {
	test("first live session to claim wins; a second concurrent claim sees the existing owner", () => {
		const h = home();
		recordMessage(baseMessage(), h);
		const first = claimReplyOwnership("msg-1", "sess-A", process.pid, h);
		expect(first.claimed).toBe(true);
		const second = claimReplyOwnership("msg-1", "sess-B", 222, h);
		expect(second.claimed).toBe(false);
		if (!second.claimed) expect(second.ownerSession).toBe("sess-A");
	});

	test("the SAME session re-claiming (lease renewal) always succeeds", () => {
		const h = home();
		recordMessage(baseMessage(), h);
		claimReplyOwnership("msg-1", "sess-A", 111, h);
		const renewed = claimReplyOwnership("msg-1", "sess-A", 111, h);
		expect(renewed.claimed).toBe(true);
	});

	test("an EXPIRED lease is claimable by a different session (owner-death recovery)", () => {
		const h = home();
		recordMessage(baseMessage(), h);
		// Claim with a lease that is already expired at claim time (simulates a
		// crashed owner whose lease window has passed).
		claimReplyOwnership("msg-1", "sess-A", 111, h, -1);
		const takeover = claimReplyOwnership("msg-1", "sess-B", 222, h);
		expect(takeover.claimed).toBe(true);
		expect(readMessage("msg-1", h)?.replyOwnerSession).toBe("sess-B");
	});

	test("releaseReplyOwnership by the current owner opens the lease immediately", () => {
		const h = home();
		recordMessage(baseMessage(), h);
		claimReplyOwnership("msg-1", "sess-A", 111, h);
		releaseReplyOwnership("msg-1", "sess-A", h);
		const message = readMessage("msg-1", h)!;
		expect(leaseIsOpen(message)).toBe(true);
		const takeover = claimReplyOwnership("msg-1", "sess-B", 222, h);
		expect(takeover.claimed).toBe(true);
	});

	test("releaseReplyOwnership by a NON-owner is a no-op (cannot release someone else's lease)", () => {
		const h = home();
		recordMessage(baseMessage(), h);
		claimReplyOwnership("msg-1", "sess-A", 111, h);
		releaseReplyOwnership("msg-1", "sess-B", h);
		const message = readMessage("msg-1", h)!;
		expect(message.replyOwnerSession).toBe("sess-A");
		expect(leaseIsOpen(message)).toBe(false);
	});

	test("claimReplyOwnership on an unknown message throws rather than silently creating one", () => {
		const h = home();
		expect(() => claimReplyOwnership("never-recorded", "sess-A", 111, h)).toThrow();
	});

	test("leaseIsOpen is true for a message that was never claimed", () => {
		const h = home();
		recordMessage(baseMessage(), h);
		expect(leaseIsOpen(readMessage("msg-1", h)!)).toBe(true);
	});
});

describe("ledger secondary index reconciliation and bad conditions", () => {
	test("reconciles external raw JSON writes, deletions, corrupt JSON, and preserves requestId ?? id fallback", () => {
		const h = home();
		ensureThread("t-ext", "obj", "peer-a", ["peer-a", "peer-b"], h);
		recordMessage(baseMessage({ id: "m-1", threadId: "t-ext", createdAt: 100 }), h);
		expect(listThreadMessages("t-ext", h).map((m) => m.id)).toEqual(["m-1"]);

		const msgDir = join(h, ".svelka", "wire-ledger", "messages");
		// External raw write without calling recordMessage() (no requestId -> falls back to id)
		writeFileSync(
			join(msgDir, "ext-raw.json"),
			JSON.stringify(
				baseMessage({
					id: "ext-raw",
					threadId: "t-ext",
					from: "peer-a",
					replyOwnerSession: "sess-ext",
					createdAt: 200,
				}),
			),
		);
		// Corrupt JSON file in messages dir
		writeFileSync(join(msgDir, "corrupt.json"), "{not-valid-json");

		expect(listThreadMessages("t-ext", h).map((m) => m.id)).toEqual(["m-1", "ext-raw"]);
		expect(findOwnedRequest("ext-raw", "sess-ext", h)?.id).toBe("ext-raw");

		completeDeliveredReply("ext-raw", "sess-ext", "peer-a", h);
		expect(listThreadMessages("t-ext", h).find((m) => m.id === "ext-raw")?.state).toBe("answered");

		// External deletion of raw file prunes stale index row cleanly
		unlinkSync(join(msgDir, "ext-raw.json"));
		expect(listThreadMessages("t-ext", h).map((m) => m.id)).toEqual(["m-1"]);
		expect(findOwnedRequest("ext-raw", "sess-ext", h)).toBeNull();
	});

	test("still refuses symlinked message files on indexed reads", () => {
		const root = home();
		const outside = join(root, "outside.json");
		writeFileSync(outside, JSON.stringify(baseMessage({ id: "sym-1", threadId: "t-sym" })));
		recordMessage(baseMessage({ id: "seed", threadId: "t-sym" }), root);
		const msgDir = join(root, ".svelka", "wire-ledger", "messages");
		symlinkSync(outside, join(msgDir, "sym-1.json"));
		expect(() => listThreadMessages("t-sym", root)).toThrow(/wire ledger refuses symlink/);
	});
});
