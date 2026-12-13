import { describe, expect, test } from "bun:test";
import { buildRegistry } from "../cli/registry-setup.ts";
import { makeDispatchFleet } from "./fleet.ts";
import { makeDispatchNest } from "./nest.ts";
import { clearSessionsForTest, getSession } from "./swarm-session.ts";
import {
	cancelZeusSession,
	dispatchZeusInBackground,
	joinZeusBackground,
} from "./zeus.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ToolContext } from "../tools/types.ts";
import { observingProviderFixture } from "../agent/verification-test-fixture.ts";

/** Mock provider: optional delay, abort-aware (throws on signal like a real stream). */
function mockProvider(text: string, delayMs = 0): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete(args: { signal?: AbortSignal; systemPrompt: string }) {
			const signal = args?.signal;
			if (signal?.aborted) throw new Error("aborted");
			if (delayMs > 0) {
				await new Promise<void>((resolve, reject) => {
					const t = setTimeout(resolve, delayMs);
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(t);
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			}
			const content = text.startsWith("[") && !args.systemPrompt.includes("You are a task router")
				? "SUMMARY: read x\nCONFIDENCE: 80\nSVELKA_EVIDENCE: {\"summary\": \"read x\", \"claims\": [{\"claim\": \"x inspected\", \"evidence\": [\"src/x.ts:1\"]}], \"verification\": [\"Read src/x.ts\"], \"uncertainties\": [], \"verdict\": \"pass\"}"
				: text;
			yield { type: "text", content };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

function deps(provider: LLMProvider, parent = "parent-1") {
	return {
		provider,
		model: "test",
		maxTokens: 100,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: "/tmp", env: {}, readFileState: new Map(), swarmSessionId: parent } as ToolContext,
	};
}

const WORKER_TEXT = "SUMMARY: found it\nCONFIDENCE: 80\nCLAIM: x\nEVIDENCE: src/a.ts:1";

describe("per-session cancellation", () => {
	test("cancel stops a running session; join reports cancelled, no merge race", async () => {
		clearSessionsForTest();
		const { sessionId } = dispatchZeusInBackground(
			deps(mockProvider(WORKER_TEXT, 500)),
			[{ type: "reader", task: "slow read" }],
		);
		await Bun.sleep(50);
		const first = cancelZeusSession(sessionId);
		expect(first.cancelled).toBe(true);
		// Idempotent: second cancel is a no-op, completed sessions unharmed.
		const second = cancelZeusSession(sessionId);
		expect(second.cancelled).toBe(false);
		expect(second.reason).toContain("already cancelled");
		expect(cancelZeusSession("00000000-0000-0000-0000-000000000000").cancelled).toBe(false);
		const t0 = Date.now();
		const joined = await joinZeusBackground(sessionId);
		// Resolves via the abort path, not the 500ms natural finish.
		expect(Date.now() - t0).toBeLessThan(450);
		expect(joined.isError).toBe(true);
		expect(joined.content).toMatch(/cancelled/i);
		expect(getSession(sessionId)?.status).toBe("cancelled");
	});

	test("cancelling one session leaves siblings untouched", async () => {
		clearSessionsForTest();
		const slow = dispatchZeusInBackground(deps(mockProvider(WORKER_TEXT, 400)), [
			{ type: "reader", task: "slow" },
		]);
		const fast = dispatchZeusInBackground(deps(mockProvider(WORKER_TEXT)), [
			{ type: "reader", task: "fast" },
		]);
		await Bun.sleep(30);
		expect(cancelZeusSession(slow.sessionId).cancelled).toBe(true);
		const fastJoined = await joinZeusBackground(fast.sessionId);
		expect(fastJoined.isError).toBeFalsy();
		expect(fastJoined.content).toContain("found it");
		expect(getSession(fast.sessionId)?.status).toBe("completed");
		expect(getSession(slow.sessionId)?.status).toBe("cancelled");
	});

	test("fleet and nest dispatches register sessions with worker outcomes", async () => {
		clearSessionsForTest();
		const fixture = observingProviderFixture();
		const fleet = makeDispatchFleet({
			provider: fixture.provider, baseRegistry: fixture.registry, baseCtx: fixture.context,
			workerModel: fixture.provider.model, maxTokens: 512,
		});
		const fr = await fleet("Read the fixture").finally(() => fixture.close());
		expect(fr.content).toMatch(/\[fleet session [0-9a-f-]{36}\]/);
		const fleetId = /\[fleet session ([0-9a-f-]{36})\]/.exec(fr.content)![1]!;
		const fs = getSession(fleetId)!;
		expect(fs.kind).toBe("fleet");
		expect(fs.status).toBe("completed");
		expect(fs.workers.length).toBeGreaterThan(0);

		const nest = makeDispatchNest(deps(mockProvider("SUMMARY: nested\nCONFIDENCE: 60\nFINDINGS: ok")));
		const nr = await nest([{ type: "reader", task: "nest read" }]);
		expect(nr.content).toMatch(/\[nest session [0-9a-f-]{36}\]/);
	});
});

describe("parent↔swarm concurrency proof", () => {
	test("main work overlaps worker execution (5 parallel workers)", async () => {
		clearSessionsForTest();
		const WORKER_MS = 250;
		// Deterministic overlap proof: count how many worker streams are inside the
		// provider at once. A serial executor would never exceed 1; a loaded machine
		// only slows the run, it does not change the max concurrency. This replaces
		// the previous wall-clock bound (`joinEnd < 1500ms`), which flaked when other
		// peers loaded the box even though the workers still ran in parallel.
		let live = 0;
		let maxLive = 0;
		const provider = {
			type: "openai",
			model: "test",
			async *complete(args: { signal?: AbortSignal; systemPrompt: string }) {
				live += 1;
				maxLive = Math.max(maxLive, live);
				try {
					if (args?.signal?.aborted) throw new Error("aborted");
					await Bun.sleep(WORKER_MS);
					yield { type: "text", content: WORKER_TEXT };
					yield { type: "done", stopReason: "stop" };
				} finally {
					live -= 1;
				}
			},
			async completeSync() {
				return "";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["test"];
			},
		} as unknown as LLMProvider;
		const { sessionId } = dispatchZeusInBackground(deps(provider), [
			{ type: "reader", task: "w1" },
			{ type: "reader", task: "w2" },
			{ type: "scout", task: "w3" },
			{ type: "scout", task: "w4" },
			{ type: "reader", task: "w5" },
		]);
		// T1: dispatch never blocks the parent — the session is live immediately.
		expect(getSession(sessionId)?.status).toBe("running");
		// T2: dependency boundary reached, join consumes the result.
		const joined = await joinZeusBackground(sessionId);
		expect(joined.isError).toBeFalsy();
		expect(joined.content).toContain("found it");
		// T3: the five workers genuinely overlapped (parallel, not serial).
		expect(maxLive).toBeGreaterThanOrEqual(2);
	});
});
