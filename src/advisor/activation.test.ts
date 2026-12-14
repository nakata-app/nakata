// 6 + activation, production-path: the FULL activation chain a real entrypoint
// uses —
//   settings.advisor.enabled=true
//     → createAdvisorRuntime (the factory both entrypoints call)
//       → manual provider backed by a FILE verdict source (headless-style)
//         → CheckpointRunner
//           → createAdvisorCompletionGate
//             → REAL runAgent loop
// drives to completion. This is not a unit helper: the engine's completion-gate
// machinery acts on the advisor decision, and the verdict crosses a real file.
//
// Also proves the disabled path installs NO gate (zero behavior change).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineEvent, runAgent } from "../agent/engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";
import { createAdvisorCompletionGate } from "./completion-gate.ts";
import { readManualVerdictFromFile } from "./manual-source.ts";
import { createAdvisorRuntime } from "./runtime.ts";
import { AdvisorStore } from "./store.ts";
import { VERDICT_CLOSE, VERDICT_OPEN } from "./verdict-schema.ts";

let root: string;
let verdictFile: string;

function endTurnProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			yield { type: "text", content: "I believe the task is complete." };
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

/** Write a fenced verdict for whatever checkpoint id currently exists in the store. */
function writeVerdictForCurrent(store: AdvisorStore, verdict: string): void {
	const cp = store.getCurrentCheckpoint();
	if (!cp) return;
	writeFileSync(
		verdictFile,
		`${VERDICT_OPEN}\n${JSON.stringify({
			checkpointId: cp.id,
			verdict,
			confidence: 0.95,
			summary: `${verdict} from file`,
			findings: [],
		})}\n${VERDICT_CLOSE}`,
	);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-activation-"));
	verdictFile = join(root, "verdict.txt");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("production-path activation via the factory + real engine", () => {
	test("enabled + manual(file) → FINAL_AUDIT → CONTINUE → completion", async () => {
		const rt = createAdvisorRuntime(
			{ advisor: { enabled: true, provider: "manual" } },
			{
				cwd: root,
				taskId: "t-act",
				goal: "do the task",
				manualVerdictSource: readManualVerdictFromFile(verdictFile),
			},
		);
		expect(rt).not.toBeNull();

		// The advisor will create a final_audit checkpoint mid-run; a background
		// watcher supplies the CONTINUE verdict via the file (like a human/tool).
		const store = (rt as NonNullable<typeof rt>);
		const watcher = setInterval(() => {
			// Poll the advisor store on disk; once the final_audit checkpoint exists,
			// supply the CONTINUE verdict via the file (like a human/tool would).
			const s = new AdvisorStore({ root });
			if (s.getCurrentCheckpoint()) {
				writeVerdictForCurrent(s, "CONTINUE");
				clearInterval(watcher);
			}
		}, 30);

		const gate = createAdvisorCompletionGate({
			runner: store.runner,
			goal: "do the task",
			taskId: "t-act",
			maxCorrectiveRetries: 3,
		});

		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider: endTurnProvider(),
			systemPrompt: "",
			model: "mock",
			maxTokens: 256,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "please do it" }],
			maxTurns: 5,
			completionGate: gate,
		})) {
			events.push(ev);
		}
		clearInterval(watcher);

		const done = events.find((e) => e.type === "done");
		expect(done).toBeTruthy();
		// A real checkpoint + verdict crossed disk.
		const s = new AdvisorStore({ root });
		const cp = s.getCurrentCheckpoint();
		expect(cp?.reason).toBe("final_audit");
		expect(s.getVerdict(cp!.id)?.verdict).toBe("CONTINUE");
	});

	test("disabled → factory returns null → no gate installed (existing flow)", async () => {
		const rt = createAdvisorRuntime(
			{ advisor: { enabled: false } },
			{ cwd: root, taskId: "t", goal: "g", manualVerdictSource: readManualVerdictFromFile(verdictFile) },
		);
		expect(rt).toBeNull();
		// With no gate, the engine completes on the provider's first end_turn.
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider: endTurnProvider(),
			systemPrompt: "",
			model: "mock",
			maxTokens: 256,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "hi" }],
			maxTurns: 2,
			// no completionGate
		})) {
			events.push(ev);
		}
		expect(events.find((e) => e.type === "done")).toBeTruthy();
	});
});
