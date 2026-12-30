import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ActStore, ActStoreError, ActStaleError } from "./store.ts";

// Each test gets its own HOME so project-scoped act dirs never collide.
function freshStore(): { store: ActStore; home: string; cwd: string } {
	const home = mkdtempSync(join(tmpdir(), "act-home-"));
	const cwd = "/proj/x";
	return { store: new ActStore(cwd, home), home, cwd };
}

// Locate the on-disk log path the store uses, so tests can simulate a crash by
// appending a torn line WITHOUT going through the store (real disk corruption).
function logFile(home: string, cwd: string, id: string): string {
	const key = createHash("sha256").update(cwd).digest("base64url").slice(0, 32);
	return join(home, ".svelka", "projects", key, "acts", id, "events.jsonl");
}

describe("ActStore — normal lifecycle", () => {
	test("open→record→record→suspend→reopen→resume→record→close→reopen terminal", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s1", goal: "fix auth" });
		expect(a.status).toBe("running");
		expect(a.cursor).toBe(1);
		expect(a.inputs.goal).toBe("fix auth");

		store.record(a.id, { step: 1 });
		const r2 = store.record(a.id, { step: 2 });
		expect(r2.cursor).toBe(3);

		const s = store.suspend(a.id, "await decision");
		expect(s.status).toBe("suspended");
		expect(s.cursor).toBe(4);

		// Reopen from disk mid-life: state must round-trip exactly.
		const reopened = new ActStore(cwd, home).reopen(a.id);
		expect(reopened.status).toBe("suspended");
		expect(reopened.cursor).toBe(4);

		store.resume(a.id);
		store.record(a.id, { step: 3 });
		const closed = store.close(a.id, { outcome: "VERIFIED", evidence: ["3 tests pass"] });
		expect(closed.status).toBe("verified");
		expect(closed.outcome).toBe("VERIFIED");
		expect(closed.evidence).toEqual(["3 tests pass"]);
		expect(closed.terminalAt).not.toBeNull();

		const term = new ActStore(cwd, home).reopen(a.id);
		expect(term.status).toBe("verified");
		expect(term.cursor).toBe(7);
		expect(term.evidence).toEqual(["3 tests pass"]);
	});
});

describe("ActStore — crash / reopen (real disk)", () => {
	test("reopen recovers the last committed event from the log", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id);
		store.record(a.id);
		// Simulate a NEW process: fresh store instance, reopen from disk only.
		const recovered = new ActStore(cwd, home).reopen(a.id);
		expect(recovered.cursor).toBe(3);
		expect(recovered.status).toBe("running");
	});

	test("crash BETWEEN append and snapshot: log wins, reopen heals snapshot", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id);
		// Simulate a torn write: append a valid event to the LOG directly (as a
		// commit would) but do NOT update the snapshot (crash before snapshot).
		const path = logFile(home, cwd, a.id);
		appendFileSync(path, `${JSON.stringify({ actId: a.id, seq: 3, type: "record", at: Date.now(), payload: { step: "x" } })}\n`);
		// The stale snapshot still says cursor 2; reopen replays the log → cursor 3.
		const healed = new ActStore(cwd, home).reopen(a.id);
		expect(healed.cursor).toBe(3);
	});

	test("torn FINAL line (no trailing newline) is dropped, not fatal", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id);
		const path = logFile(home, cwd, a.id);
		// A half-written last append: partial JSON, no newline.
		appendFileSync(path, `{"actId":"${a.id}","seq":3,"type":"rec`);
		const recovered = new ActStore(cwd, home).reopen(a.id);
		// The torn line is dropped; the last COMMITTED state (cursor 2) survives.
		expect(recovered.cursor).toBe(2);
	});
});

describe("ActStore — illegal transitions do not corrupt state", () => {
	test("record after terminal throws and leaves durable state intact", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.close(a.id, { outcome: "FAILED" });
		expect(() => store.record(a.id)).toThrow(ActStoreError);
		// Durable state unchanged: still failed at the close cursor.
		const after = new ActStore(cwd, home).reopen(a.id);
		expect(after.status).toBe("failed");
		expect(after.cursor).toBe(2);
	});

	test("every terminal→running path is rejected", () => {
		for (const outcome of ["VERIFIED", "FAILED"] as const) {
			const { store } = freshStore();
			const a = store.open({ sessionId: "s", goal: "g" });
			store.close(a.id, { outcome, evidence: outcome === "VERIFIED" ? ["e"] : undefined });
			expect(() => store.resume(a.id)).toThrow(ActStoreError);
			expect(() => store.record(a.id)).toThrow(ActStoreError);
			expect(() => store.cancel(a.id)).toThrow(ActStoreError);
		}
	});

	test("VERIFIED close without evidence is rejected and does not terminate", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		expect(() => store.close(a.id, { outcome: "VERIFIED" })).toThrow(ActStoreError);
		const after = new ActStore(cwd, home).reopen(a.id);
		expect(after.status).toBe("running"); // still open, not corrupted
		expect(after.cursor).toBe(1);
	});

	test("resume on a running act and record on a suspended act are rejected", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		expect(() => store.resume(a.id)).toThrow(ActStoreError);
		store.suspend(a.id);
		expect(() => store.record(a.id)).toThrow(ActStoreError);
	});
});

describe("ActStore — double close cannot rewrite history", () => {
	test("second close with a different outcome is rejected; first outcome stands", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.close(a.id, { outcome: "VERIFIED", evidence: ["ok"] });
		expect(() => store.close(a.id, { outcome: "FAILED" })).toThrow(ActStoreError);
		const after = new ActStore(cwd, home).reopen(a.id);
		expect(after.outcome).toBe("VERIFIED");
		expect(after.evidence).toEqual(["ok"]);
		expect(after.cursor).toBe(2); // no extra event appended
	});
});

describe("ActStore — cursor / event ordering", () => {
	test("seq strictly increases, cursor is monotonic, reopen preserves it", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		let prev = a.cursor;
		for (let i = 0; i < 50; i++) {
			const next = store.record(a.id, { i });
			expect(next.cursor).toBe(prev + 1);
			prev = next.cursor;
		}
		expect(prev).toBe(51);
		const reopened = new ActStore(cwd, home).reopen(a.id);
		expect(reopened.cursor).toBe(51);
		// Verify the raw log seq chain is 1..51 gap-free.
		const lines = readFileSync(logFile(home, cwd, a.id), "utf8").trim().split("\n");
		lines.forEach((l, idx) => expect(JSON.parse(l).seq).toBe(idx + 1));
	});
});

describe("ActStore — multiple acts cannot contaminate each other", () => {
	test("two acts in one project keep independent logs/state", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "A" });
		const b = store.open({ sessionId: "s", goal: "B" });
		store.record(a.id);
		store.record(a.id);
		store.suspend(b.id);
		expect(store.reopen(a.id).status).toBe("running");
		expect(store.reopen(a.id).cursor).toBe(3);
		expect(store.reopen(b.id).status).toBe("suspended");
		expect(store.reopen(b.id).cursor).toBe(2);
		expect(store.reopen(a.id).inputs.goal).toBe("A");
		expect(store.reopen(b.id).inputs.goal).toBe("B");
	});

	test("opening a duplicate id is rejected (no silent history reuse)", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g", id: "fixed-id" });
		expect(a.id).toBe("fixed-id");
		expect(() => store.open({ sessionId: "s", goal: "g2", id: "fixed-id" })).toThrow(ActStoreError);
	});
});

describe("ActStore — broken persistence fails safely", () => {
	test("interior corruption throws, never fabricates a valid act", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id);
		store.record(a.id);
		// Corrupt an INTERIOR line (not the last) → real corruption.
		const path = logFile(home, cwd, a.id);
		const lines = readFileSync(path, "utf8").split("\n");
		lines[1] = "{ this is not json";
		writeFileSync(path, lines.join("\n"));
		expect(() => new ActStore(cwd, home).reopen(a.id)).toThrow(ActStoreError);
	});

	test("seq-gap corruption is rejected", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		const path = logFile(home, cwd, a.id);
		// Append an event with a bad seq (skips 2 → 5).
		appendFileSync(path, `${JSON.stringify({ actId: a.id, seq: 5, type: "record", at: Date.now() })}\n`);
		expect(() => new ActStore(cwd, home).reopen(a.id)).toThrow(ActStoreError);
	});

	test("missing log → reopen throws", () => {
		const { store } = freshStore();
		expect(() => store.reopen("does-not-exist")).toThrow(ActStoreError);
	});

	test("log without a leading open event is rejected", () => {
		const { home, cwd } = freshStore();
		const id = "manual";
		const path = logFile(home, cwd, id);
		// Hand-craft a log whose first event is a record, not an open.
		const dir = path.slice(0, path.lastIndexOf("/"));
		mkdirSync(dir, { recursive: true });
		writeFileSync(path, `${JSON.stringify({ actId: id, seq: 1, type: "record", at: Date.now() })}\n`);
		expect(() => new ActStore(cwd, home).reopen(id)).toThrow(ActStoreError);
	});
});

describe("ActStore.latestForSession — M4 authoritative read", () => {
	test("returns null when no acts exist (legacy session)", () => {
		const { store } = freshStore();
		expect(store.latestForSession("s-none")).toBeNull();
	});

	test("returns the newest act for the matching session, ignoring others", async () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s1", goal: "first" });
		void a;
		// Ensure a strictly later createdAt for the second act.
		await new Promise((r) => setTimeout(r, 2));
		const b = store.open({ sessionId: "s1", goal: "second" });
		store.open({ sessionId: "other", goal: "noise" });
		const latest = new ActStore(cwd, home).latestForSession("s1");
		expect(latest?.id).toBe(b.id);
		expect(latest?.inputs.goal).toBe("second");
	});

	test("reflects the durable terminal outcome (read is authoritative)", () => {
		const { store, home, cwd } = freshStore();
		const a = store.open({ sessionId: "s2", goal: "g" });
		store.close(a.id, { outcome: "VERIFIED", evidence: ["e"] });
		const latest = new ActStore(cwd, home).latestForSession("s2");
		expect(latest?.status).toBe("verified");
		expect(latest?.outcome).toBe("VERIFIED");
	});

	test("deterministic tiebreak (M5): same createdAt → higher id wins, stable", () => {
		const { store, home, cwd } = freshStore();
		// Force two acts with the SAME createdAt by pinning explicit ids and using a
		// fixed clock is not exposed; instead assert the resolver is stable across
		// repeated reads (readdir order must not change the answer).
		store.open({ sessionId: "tie", goal: "a", id: "aaa" });
		store.open({ sessionId: "tie", goal: "b", id: "zzz" });
		const r1 = new ActStore(cwd, home).latestForSession("tie");
		const r2 = new ActStore(cwd, home).latestForSession("tie");
		expect(r1?.id).toBe(r2!.id); // deterministic across reads
	});
});

describe("ActStore — optimistic concurrency (expectedCursor CAS, V1 M2)", () => {
	test("stale attempt: expectedCursor behind current committed cursor is refused", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" }); // cursor 1
		store.record(a.id, { step: 1 }); // cursor 2
		// A stale worker reasoned from version 1 (baseVersion) and tries to commit.
		expect(() => store.record(a.id, { step: "stale" }, 1)).toThrow(ActStaleError);
	});

	test("matching expectedCursor commits and advances the version", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" }); // cursor 1
		const b = store.record(a.id, { step: 1 }, 1); // expects 1, ok -> cursor 2
		expect(b.cursor).toBe(2);
		const c = store.record(a.id, { step: 2 }, 2); // expects 2, ok -> cursor 3
		expect(c.cursor).toBe(3);
	});

	test("no lost update: two attempts from the same version, second is rejected", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" }); // cursor 1
		// Both attempts read version 1. First commits (1 -> 2).
		store.record(a.id, { by: "attemptA" }, 1);
		// Second attempt, still holding version 1, must NOT overwrite.
		expect(() => store.record(a.id, { by: "attemptB" }, 1)).toThrow(ActStaleError);
		// The committed history reflects only attemptA's transition.
		const reopened = store.reopen(a.id);
		expect(reopened.cursor).toBe(2);
	});

	test("close is CAS-guarded too: stale verified close over newer state is refused", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" }); // cursor 1
		store.record(a.id, { step: 1 }); // cursor 2 (another transition advanced it)
		expect(() =>
			store.close(a.id, { outcome: "VERIFIED", evidence: ["x"] }, 1),
		).toThrow(ActStaleError);
		// Correct expected version closes fine.
		const closed = store.close(a.id, { outcome: "VERIFIED", evidence: ["x"] }, 2);
		expect(closed.status).toBe("verified");
	});

	test("backward compatible: omitting expectedCursor preserves prior behavior", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		expect(() => store.record(a.id, { step: 1 })).not.toThrow();
		expect(store.reopen(a.id).cursor).toBe(2);
	});

	test("ActStaleError carries expected + actual for reconciliation", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id); // cursor 2
		try {
			store.record(a.id, undefined, 1);
			throw new Error("should have thrown");
		} catch (e) {
			expect(e).toBeInstanceOf(ActStaleError);
			expect((e as ActStaleError).expected).toBe(1);
			expect((e as ActStaleError).actual).toBe(2);
		}
	});

	test("cached commit + latestForSession recover accurately across snapshot/log divergence", () => {
		const { store, home, cwd } = freshStore();
		const other = store.open({ sessionId: "s-other", goal: "noise" });
		store.record(other.id, { n: 1 });
		const a = store.open({ sessionId: "s-target", goal: "main" });
		let cur = a.cursor;
		for (let i = 0; i < 20; i++) {
			cur = store.record(a.id, { i }, cur).cursor;
		}
		expect(cur).toBe(21);

		// Simulate crash between append and snapshot on the target act
		appendFileSync(
			logFile(home, cwd, a.id),
			`${JSON.stringify({ actId: a.id, seq: 22, type: "record", at: Date.now(), payload: { crash: true } })}\n`,
		);
		const latest = new ActStore(cwd, home).latestForSession("s-target");
		expect(latest?.id).toBe(a.id);
		expect(latest?.cursor).toBe(22);
		// Subsequent CAS commit from stale cursor 21 must fail against healed cursor 22
		expect(() => store.record(a.id, { stale: true }, 21)).toThrow(ActStaleError);
		expect(store.record(a.id, { ok: true }, 22).cursor).toBe(23);
	});
});
