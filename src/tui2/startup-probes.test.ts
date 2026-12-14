import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import {
	createAwayRecapController,
	runStartupUpdateProbes,
} from "./startup-probes.ts";

const FAKE_PROVIDER: LLMProvider = {
	type: "anthropic",
	model: "claude-sonnet-4-5",
	async *complete() {
		/* unused */
	},
	async completeSync() {
		return "";
	},
	async healthCheck() {
		return true;
	},
	async listModels() {
		return [];
	},
};

describe("createAwayRecapController", () => {
	test("emits idle recap card and drops stale recap if session switched mid-flight", async () => {
		let sessionId = "sess-a";
		let recapFired = false;
		const applied: unknown[] = [];
		const removed: string[] = [];
		let renders = 0;

		const ctl = createAwayRecapController({
			getCwd: () => "/tmp",
			getSessionId: () => sessionId,
			getProvider: () => FAKE_PROVIDER,
			getModel: () => "claude-sonnet-4-5",
			isBusy: () => false,
			getLastActivity: () => 0,
			getRecapFired: () => recapFired,
			setRecapFired: (v) => {
				recapFired = v;
			},
			turnState: {
				apply: (ev) => {
					applied.push(ev);
					return 0;
				},
				removeSystemRows: (prefix) => {
					removed.push(prefix);
					return 0;
				},
			},
			requestRender: () => {
				renders += 1;
			},
			env: { SVELKA_AWAY_SUMMARY: "1" },
			now: () => 20 * 60 * 1000,
			readPrior: () => [{ type: "user", content: "hello" }],
			summarize: (async () => ({
				summary: "All good",
				lastUser: "hello",
				messageCount: 1,
			})) as never,
		});
		try {
			expect(await ctl.tick()).toBe(true);
			expect(recapFired).toBe(true);
			expect(removed).toEqual(["※ recap:"]);
			expect(applied).toHaveLength(1);
			expect(renders).toBe(1);

			// Second tick while already fired -> no-op
			expect(await ctl.tick()).toBe(false);
		} finally {
			ctl.dispose();
		}

		// Simulate session switching mid-flight before summarize resolves -> must NOT leak!
		recapFired = false;
		const leaked: unknown[] = [];
		const ctlLeak = createAwayRecapController({
			getCwd: () => "/tmp",
			getSessionId: () => sessionId,
			getProvider: () => FAKE_PROVIDER,
			getModel: () => "claude-sonnet-4-5",
			isBusy: () => false,
			getLastActivity: () => 0,
			getRecapFired: () => recapFired,
			setRecapFired: (v) => {
				recapFired = v;
			},
			turnState: {
				apply: (ev) => {
					leaked.push(ev);
					return 0;
				},
				removeSystemRows: () => 0,
			},
			requestRender: () => {},
			env: { SVELKA_AWAY_SUMMARY: "1" },
			now: () => 20 * 60 * 1000,
			readPrior: () => [{ type: "user", content: "old" }],
			summarize: (async () => {
				sessionId = "sess-b";
				return { summary: "stale", lastUser: "old", messageCount: 1 };
			}) as never,
		});
		try {
			expect(await ctlLeak.tick()).toBe(false);
			expect(leaked).toHaveLength(0);
		} finally {
			ctlLeak.dispose();
		}
	});
});

describe("runStartupUpdateProbes", () => {
	test("emits passive notice, persists 'Skip forever', and dispatches 'Update now'", async () => {
		const applied: unknown[] = [];
		let persistedSkip = 0;

		await runStartupUpdateProbes({
			getCwd: () => "/tmp",
			getAskUser: () => async () => ["Skip forever"],
			commandRegistry: {} as never,
			getLiveContext: () => ({}) as never,
			turnState: {
				apply: (ev) => {
					applied.push(ev);
					return 0;
				},
			},
			requestRender: () => {},
			checkNotice: async () => "New version 9.9.9 available",
			fetchLatestVersion: async () => "9.9.9",
			currentVersion: "0.1.34",
			loadSkipPref: () => false,
			persistSkipPref: () => {
				persistedSkip += 1;
			},
		});
		expect(persistedSkip).toBe(1);
		expect(applied).toContainEqual({
			type: "system",
			content: "New version 9.9.9 available",
			isError: false,
		});

		const upgraded: unknown[] = [];
		await runStartupUpdateProbes({
			getCwd: () => "/tmp",
			getAskUser: () => async () => ["Update now"],
			commandRegistry: {} as never,
			getLiveContext: () => ({}) as never,
			turnState: {
				apply: (ev) => {
					upgraded.push(ev);
					return 0;
				},
			},
			requestRender: () => {},
			checkNotice: async () => null,
			fetchLatestVersion: async () => "9.9.9",
			currentVersion: "0.1.34",
			loadSkipPref: () => false,
			runUpgrade: async () => ({ kind: "local", content: "Updated OK", isError: false }),
		});
		expect(upgraded).toEqual([{ type: "system", content: "Updated OK", isError: false }]);
	});
});
