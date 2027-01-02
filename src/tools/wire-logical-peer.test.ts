import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	defaultLogicalPeerId,
	isKnownLogicalPeerAlive,
	listLiveLogicalPeerSessions,
	logicalPeerLivenessSnapshot,
	registerLogicalPeerSession,
	unregisterLogicalPeerSession,
} from "./wire-logical-peer.ts";

function home(): string {
	return mkdtempSync(join(tmpdir(), "wire-logical-peer-"));
}

describe("logical peer session registry", () => {
	test("registering two sessions under the SAME logical peer id makes both listed live", () => {
		const h = home();
		registerLogicalPeerSession("svelka-project", "sess-1", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		registerLogicalPeerSession("svelka-project", "sess-2", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		const live = listLiveLogicalPeerSessions("svelka-project", h);
		expect(live.map((s) => s.sessionId).sort()).toEqual(["sess-1", "sess-2"]);
	});

	test("a session registered under a DIFFERENT logical peer is not listed", () => {
		const h = home();
		registerLogicalPeerSession("svelka-project", "sess-1", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		registerLogicalPeerSession("orion-project", "sess-9", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		const live = listLiveLogicalPeerSessions("svelka-project", h);
		expect(live.map((s) => s.sessionId)).toEqual(["sess-1"]);
	});

	test("a session whose PID is dead is pruned from the live list (owner-death recovery)", () => {
		const h = home();
		// A pid that (almost certainly) does not exist: a huge, out-of-range value.
		const deadPid = 999_999;
		registerLogicalPeerSession("svelka-project", "sess-dead", "ws://127.0.0.1:9741", {
			pid: deadPid,
			home: h,
		});
		registerLogicalPeerSession("svelka-project", "sess-alive", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		const live = listLiveLogicalPeerSessions("svelka-project", h);
		expect(live.map((s) => s.sessionId)).toEqual(["sess-alive"]);
	});

	test("re-registering the SAME session preserves its original registeredAt but bumps updatedAt", async () => {
		const h = home();
		registerLogicalPeerSession("svelka-project", "sess-1", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		const first = listLiveLogicalPeerSessions("svelka-project", h)[0]!;
		await new Promise((r) => setTimeout(r, 5));
		registerLogicalPeerSession("svelka-project", "sess-1", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		const second = listLiveLogicalPeerSessions("svelka-project", h)[0]!;
		expect(second.registeredAt).toBe(first.registeredAt);
		expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
	});

	test("unregisterLogicalPeerSession removes exactly that session", () => {
		const h = home();
		registerLogicalPeerSession("svelka-project", "sess-1", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		registerLogicalPeerSession("svelka-project", "sess-2", "ws://127.0.0.1:9741", {
			pid: process.pid,
			home: h,
		});
		unregisterLogicalPeerSession("svelka-project", "sess-1", h);
		const live = listLiveLogicalPeerSessions("svelka-project", h);
		expect(live.map((s) => s.sessionId)).toEqual(["sess-2"]);
	});

	test("listLiveLogicalPeerSessions on a never-used registry directory returns empty, not an error", () => {
		const h = home();
		expect(listLiveLogicalPeerSessions("nobody-ever-registered", h)).toEqual([]);
	});

	test("a record from a previous boot is pruned even when its PID is reused by a live process", () => {
		const h = home();
		// Own PID is alive. A current-boot registration is live; a hand-written
		// record carrying the SAME live PID but a stale bootId must be treated as
		// dead (cross-reboot PID reuse), while a legacy record with no bootId keeps
		// the old PID-only behaviour.
		registerLogicalPeerSession("nakata-work", "current", "ws://127.0.0.1:9741", { pid: process.pid, home: h });
		const dir = join(h, ".svelka", "wire-logical-peers");
		writeFileSync(
			join(dir, "nakata-work__reused.json"),
			JSON.stringify({ logicalPeerId: "nakata-work", sessionId: "reused", pid: process.pid, relay: "ws://x", registeredAt: Date.now(), updatedAt: Date.now(), bootId: "0" }),
		);
		writeFileSync(
			join(dir, "nakata-work__legacy.json"),
			JSON.stringify({ logicalPeerId: "nakata-work", sessionId: "legacy", pid: process.pid, relay: "ws://x", registeredAt: Date.now(), updatedAt: Date.now() }),
		);
		const live = listLiveLogicalPeerSessions("nakata-work", h).map((s) => s.sessionId).sort();
		expect(live).toEqual(["current", "legacy"]);
	});
});

describe("defaultLogicalPeerId", () => {
	test("honours SVELKA_WIRE_NAME verbatim (sanitized)", () => {
		const prior = process.env.SVELKA_WIRE_NAME;
		process.env.SVELKA_WIRE_NAME = "orion";
		expect(defaultLogicalPeerId()).toBe("orion");
		if (prior === undefined) delete process.env.SVELKA_WIRE_NAME;
		else process.env.SVELKA_WIRE_NAME = prior;
	});

	test("without an env override, is stable across two calls for the SAME cwd (no pid embedded)", () => {
		const prior = process.env.SVELKA_WIRE_NAME;
		delete process.env.SVELKA_WIRE_NAME;
		const a = defaultLogicalPeerId("/Users/someone/Projects/my-project");
		const b = defaultLogicalPeerId("/Users/someone/Projects/my-project");
		expect(a).toBe(b);
		expect(a).not.toMatch(/-\d+$/); // unlike wireIdentityName(), no trailing pid
		if (prior !== undefined) process.env.SVELKA_WIRE_NAME = prior;
	});
});

describe("logical peer caching and bad conditions", () => {
	test("tolerates corrupt JSON, invalidates on register/unregister, and batches live PID checks", () => {
		const h = mkdtempSync(join(tmpdir(), "logical-peer-bad-"));
		const dir = join(h, ".svelka", "wire-logical-peers");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "nakata-work__corrupt.json"), "{broken");
		writeFileSync(
			join(dir, "nakata-work__dead.json"),
			JSON.stringify({ logicalPeerId: "nakata-work", sessionId: "dead-1", pid: 999991, relay: "http://127.0.0.1:9999", registeredAt: 1, updatedAt: 1, active: true }),
		);
		registerLogicalPeerSession("nakata-work", "live-self", "http://127.0.0.1:9999", { pid: process.pid, home: h });
		if (process.ppid > 1) {
			registerLogicalPeerSession("nakata-work", "live-parent", "http://127.0.0.1:9999", { pid: process.ppid, home: h });
		}

		const live1 = listLiveLogicalPeerSessions("nakata-work", h).map((s) => s.sessionId);
		expect(live1).toContain("live-self");
		expect(live1).not.toContain("dead-1");
		expect(isKnownLogicalPeerAlive("dead-1", "http://127.0.0.1:9999", h)).toBe(false);
		expect(isKnownLogicalPeerAlive("live-self", "http://127.0.0.1:9999", h)).toBe(true);

		const snap = logicalPeerLivenessSnapshot("http://127.0.0.1:9999", h);
		expect(snap.get("live-self")).toBe(true);
		expect(snap.get("dead-1")).toBe(false);

		unregisterLogicalPeerSession("nakata-work", "live-self", h);
		expect(isKnownLogicalPeerAlive("live-self", "http://127.0.0.1:9999", h)).toBe(false);
		expect(listLiveLogicalPeerSessions("nakata-work", h).map((s) => s.sessionId)).not.toContain("live-self");
	});
});
