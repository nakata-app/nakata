// M3 post-audit: prove the RETRY vs TERMINAL distinction that the Act mirror
// relies on. The mirror closes the Act ONLY on a terminal `done` event; a gate
// RETRY yields NO done event, so the Act stays running while the engine performs
// another bounded corrective turn. These tests pin that invariant at the engine
// level (where the retry loop lives) and at the mirror level (record ≠ close).

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, type EngineEvent } from "../agent/engine.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionGate } from "../evolution/types.ts";
import { ActMirror } from "./mirror.ts";
import { ActStore } from "./store.ts";

// A provider that always ends a turn with text + a natural stop (no tool call),
// so the engine reaches the completion-gate decision point every turn.
function textThenStopProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "stub",
		async *complete(_req: CompletionRequest): AsyncGenerator<CompletionEvent> {
			void _req;
			yield { type: "text", content: "I've completed the task." };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["stub"];
		},
	} as unknown as LLMProvider;
}

// A stub completion gate: reject (retry) for the first `retries` attempts, then
// resolve to `finalOutcome`. Mirrors the real gate's action contract.
function scriptedGate(retries: number, finalOutcome: "VERIFIED" | "INCONCLUSIVE" | "FAILED"): CompletionGate {
	return {
		maxCorrectiveRetries: retries + 5, // budget large enough that we exit via `complete`
		async evaluate({ attempt }) {
			if (attempt < retries) {
				return { action: "retry", evidence: "not done yet; keep going" };
			}
			return {
				action: "complete",
				outcome: finalOutcome,
				evidence: finalOutcome === "VERIFIED" ? "verified" : "not verified",
				completionEvidence: {
					evidenceComplete: finalOutcome === "VERIFIED",
					expectedMutation: false,
					mutations: [],
					tests: [],
					userInputRequired: false,
					toolCallCount: 0,
				},
			};
		},
	};
}

async function collectEvents(gate: CompletionGate): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const ev of runAgent({
		provider: textThenStopProvider(),
		systemPrompt: "sys",
		model: "stub",
		maxTokens: 128,
		tools: [],
		executeTool: async () => ({ content: "" }),
		messages: [{ type: "user", content: "do the task" }],
		maxTurns: 10,
		completionGate: gate,
	})) {
		events.push(ev);
	}
	return events;
}

describe("M3 audit — gate RETRY yields NO done event (Act would stay running)", () => {
	test("2 retries then complete → exactly ONE done event, at the end", async () => {
		const events = await collectEvents(scriptedGate(2, "INCONCLUSIVE"));
		const doneCount = events.filter((e) => e.type === "done").length;
		expect(doneCount).toBe(1); // retries did NOT emit done
		expect(events[events.length - 1]!.type).toBe("done");
	});

	test("during retries the stream carries no terminal → a mirror recording it stays running", async () => {
		// Simulate the query wiring: record every non-done event, close only on done.
		const home = mkdtempSync(join(tmpdir(), "m3-audit-"));
		const cwd = "/proj/audit";
		const mirror = new ActMirror({ cwd, home, sessionId: "s", goal: "do the task" });
		mirror.open();
		const events = await collectEvents(scriptedGate(2, "INCONCLUSIVE"));
		let sawTerminal = false;
		for (const ev of events) {
			if (ev.type !== "done") {
				mirror.record({ type: ev.type });
				// Invariant: while no done has arrived, the Act is still running.
				const mid = new ActStore(cwd, home).reopen(mirror.id!);
				if (!sawTerminal) expect(mid.status).toBe("running");
			} else {
				sawTerminal = true;
				mirror.closeFromGate(
					(ev.outcome ?? "INCONCLUSIVE") as "VERIFIED" | "FAILED" | "INCONCLUSIVE" | "BLOCKED",
					{ conversational: false },
				);
			}
		}
		const final = new ActStore(cwd, home).reopen(mirror.id!);
		expect(final.status).toBe("failed"); // terminal INCONCLUSIVE → status failed
		expect(final.outcome).toBe("INCONCLUSIVE");
		expect(final.terminalAt).not.toBeNull();
	});
});

describe("M3 audit — terminal INCONCLUSIVE is a real close (status failed / outcome INCONCLUSIVE)", () => {
	test("gate terminal INCONCLUSIVE closes the Act terminal", async () => {
		const home = mkdtempSync(join(tmpdir(), "m3-audit-"));
		const cwd = "/proj/inc";
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.closeFromGate("INCONCLUSIVE", { conversational: false });
		const a = new ActStore(cwd, home).reopen(m.id!);
		expect(a.status).toBe("failed");
		expect(a.outcome).toBe("INCONCLUSIVE");
		expect(a.terminalAt).not.toBeNull();
	});
});
