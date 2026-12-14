import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	agentsKey,
	createWirePresencePoller,
	fetchLiveAgents,
	isGhost,
	isGhostForRelay,
	type WireAgent,
} from "./wire-presence.ts";

describe("isGhost", () => {
	test("legacy svelka-<dead-pid> hostname is a ghost", () => {
		expect(isGhost({ hostname: "svelka-999999999" })).toBe(true);
	});

	test("workspace-aware svelka-<slug>-<dead-pid> hostname is a ghost", () => {
		// The current identity shape (svelka-<dir>-<pid>); the slug itself may
		// contain dashes, so ghost detection must anchor on the trailing pid.
		expect(isGhost({ hostname: "svelka-svelka-work-999999999" })).toBe(true);
		expect(isGhost({ hostname: "svelka-my-cool-proj-999999999" })).toBe(true);
	});

	test("current nakata-<slug>-<dead-pid> hostname is a ghost", () => {
		// wireIdentityName() now mints "nakata-<dir>-<pid>"; pruning must keep
		// working across the rename or dead sessions linger in the peer list.
		expect(isGhost({ hostname: "nakata-svelka-work-999999999" })).toBe(true);
		expect(isGhost({ hostname: "nakata-e3-999999999" })).toBe(true);
	});

	test("svelka-<slug>-<LIVE-pid> is NOT a ghost", () => {
		// This very process's pid is alive, so a session tagged with it must stay.
		expect(
			isGhost({ hostname: `svelka-proj-${process.pid}` }),
		).toBe(false);
		expect(isGhost({ hostname: `svelka-${process.pid}` })).toBe(false);
	});

	test("agy-<dead-pid> hostname is a ghost", () => {
		expect(isGhost({ hostname: "agy-f0b25a69-999999999" })).toBe(true);
		expect(isGhost({ hostname: `agy-f0b25a69-${process.pid}` })).toBe(false);
	});

	test("non-svelka hostname is never a ghost", () => {
		expect(isGhost({ hostname: "hermes" })).toBe(false);
		expect(isGhost({ hostname: "tui2" })).toBe(false);
		// A svelka-prefixed name with no trailing pid is not a ghost either.
		expect(isGhost({ hostname: "svelka-proj-alpha" })).toBe(false);
	});

	test("PID ghost filtering is local-relay only", () => {
		const remote = { hostname: "svelka-remote-workspace-999999999" };
		expect(isGhostForRelay(remote, "http://127.0.0.1:8787")).toBe(true);
		expect(isGhostForRelay(remote, "http://localhost:8787")).toBe(true);
		expect(isGhostForRelay(remote, "https://wire.example.com")).toBe(false);
	});
});
describe("agentsKey", () => {
	test("stable key from hostname+live pairs", () => {
		const agents: WireAgent[] = [
			{ id: "a", hostname: "tui2", client: "svelka", status: "online", live: "idle", publicKey: "e5f099c0" },
			{ id: "b", hostname: "hermes", client: "hermes", status: "online", live: "thinking" },
		];
		expect(agentsKey(agents)).toBe("a:tui2:svelka:idle:e5f099c0,b:hermes:hermes:thinking:");
	});

	test("empty list yields empty key", () => {
		expect(agentsKey([])).toBe("");
	});
});

describe("fetchLiveAgents", () => {
	test("missing live directory rejects so the poller can clear", async () => {
		await expect(fetchLiveAgents(join(tmpdir(), "nakata-no-such-wire-live"))).rejects.toThrow();
	});
});

describe("createWirePresencePoller", () => {
	test("start/stop lifecycle is idempotent", () => {
		const updates: WireAgent[][] = [];
		const clears: number[] = [];
		const poller = createWirePresencePoller({
			liveDir: join(tmpdir(), "nakata-no-such-wire-live"),
			intervalMs: 10_000,
			onUpdate: (agents) => updates.push(agents),
			onClear: () => clears.push(1),
		});
		poller.start();
		poller.start();
		poller.stop();
		poller.stop();
		expect(updates.length).toBe(0);
		expect(clears.length).toBe(0);
	});
});
