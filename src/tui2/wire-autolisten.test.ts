import { describe, expect, test } from "bun:test";
import { startWireAutoListen } from "./wire-autolisten.ts";

describe("startWireAutoListen", () => {
	test("respects SVELKA_WIRE_AUTOLISTEN=0 opt-out without calling wire hooks", () => {
		let started = 0;
		const ctl = startWireAutoListen({
			getCwd: () => "/tmp",
			getSessionId: () => "s1",
			env: { SVELKA_WIRE_AUTOLISTEN: "0" },
			shouldAutoListen: () => true,
			startListener: () => {
				started += 1;
			},
		});
		try {
			expect(ctl.disabled).toBe(true);
			ctl.ensureNow();
			expect(started).toBe(0);
		} finally {
			ctl.dispose();
		}
	});

	test("prepares identity once, configures context, starts listener, and no-ops once live", async () => {
		let prepared = false;
		let listening = false;
		const configured: Array<{ cwd: string; name?: string }> = [];
		const startedRelays: string[] = [];

		const ctl = startWireAutoListen({
			getCwd: () => "/repo",
			getSessionId: () => "s2",
			env: {},
			retryIntervalMs: 60_000,
			shouldAutoListen: () => true,
			isIdentityPrepared: () => prepared,
			prepareIdentity: async () => {
				prepared = true;
			},
			resolveRelay: () => "https://relay.example",
			configureIdentity: (opts) => configured.push(opts),
			readTitle: () => "My Session",
			isListening: () => listening,
			startListener: (relay) => {
				listening = true;
				startedRelays.push(relay);
			},
		});
		try {
			await Bun.sleep(15);
			expect(prepared).toBe(true);
			expect(configured[0]).toEqual({ cwd: "/repo", name: "My Session" });
			expect(startedRelays).toEqual(["https://relay.example"]);

			// Already listening -> does not start a second listener
			ctl.ensureNow();
			expect(startedRelays).toEqual(["https://relay.example"]);
		} finally {
			ctl.dispose();
		}
	});
});
