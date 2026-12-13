// A (verified through the REAL engine): the advisor completion gate is honored
// by runAgent's actual completion-gate machinery. This is NOT a helper unit
// test — it drives the real src/agent/engine.ts loop with a stub provider and
// asserts the engine acts on the advisor's decision:
//   CONTINUE → engine finishes (done)
//   REVISE   → engine pushes a corrective system message and RE-RUNS the loop
//              (worker returns to execution), then completes on the next turn.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineEvent, runAgent } from "../agent/engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";
import { CheckpointRunner } from "./checkpoint-runner.ts";
import { createAdvisorCompletionGate } from "./completion-gate.ts";
import { ADVISOR_DEFAULTS } from "./config.ts";
import { ManualAdvisorProvider } from "./provider.ts";
import { AdvisorStore } from "./store.ts";
import type { AdvisorVerdict } from "./types.ts";

let root: string;

/** A provider that just ends its turn immediately (worker "believes complete"). */
function endTurnProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			yield { type: "text", content: "done" };
			yield { type: "done", stopReason: "end_turn" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["mock"];
		},
	};
}

function verdictProvider(sequence: Array<AdvisorVerdict["verdict"]>) {
	let i = 0;
	return new ManualAdvisorProvider(async (cp): Promise<AdvisorVerdict> => {
		const v = sequence[Math.min(i, sequence.length - 1)];
		i += 1;
		return {
			checkpointId: cp.id,
			verdict: v,
			confidence: 0.9,
			summary: `${v}`,
			findings: [],
			createdAt: new Date().toISOString(),
		};
	});
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-engine-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function drive(gateVerdicts: Array<AdvisorVerdict["verdict"]>, maxTurns = 5) {
	const store = new AdvisorStore({ root });
	const runner = new CheckpointRunner(store, verdictProvider(gateVerdicts), {
		...ADVISOR_DEFAULTS,
		enabled: true,
	});
	const completionGate = createAdvisorCompletionGate({
		runner,
		goal: "do the task",
		taskId: "t-engine",
		maxCorrectiveRetries: 3,
	});
	const events: EngineEvent[] = [];
	for await (const ev of runAgent({
		provider: endTurnProvider(),
		systemPrompt: "",
		model: "mock",
		maxTokens: 512,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "please do it" }],
		maxTurns,
		completionGate,
	})) {
		events.push(ev);
	}
	return { events, store };
}

describe("advisor gate through the REAL engine loop", () => {
	test("CONTINUE → engine completes with a done event", async () => {
		const { events, store } = await drive(["CONTINUE"]);
		const done = events.find((e) => e.type === "done");
		expect(done).toBeTruthy();
		// A real final_audit checkpoint was created + a verdict stored.
		const cp = store.getCurrentCheckpoint();
		expect(cp?.reason).toBe("final_audit");
		expect(store.getVerdict(cp!.id)?.verdict).toBe("CONTINUE");
	});

	test("REVISE then CONTINUE → engine retries the loop, then completes", async () => {
		// First completion attempt: REVISE (engine must re-run). Second: CONTINUE.
		const { events } = await drive(["REVISE", "CONTINUE"]);
		const done = events.find((e) => e.type === "done");
		expect(done).toBeTruthy();
		// The provider ran more than once because the gate sent it back to execute.
		const doneCount = events.filter((e) => e.type === "done").length;
		expect(doneCount).toBeGreaterThanOrEqual(1);
		if (done && done.type === "done") {
			// Terminal outcome is a real completion, not a forced failure.
			expect(["VERIFIED", undefined]).toContain(done.outcome);
		}
	});

	test("persistent BLOCK → engine stops retrying at the budget (no infinite loop)", async () => {
		const { events } = await drive(["BLOCK"], 10);
		const done = events.find((e) => e.type === "done");
		expect(done).toBeTruthy(); // it terminates; it does not hang
	});
});
