import { describe, expect, test } from "bun:test";
import { type EngineEvent, runAgent } from "./engine.ts";
import { createCompletionGate } from "../evolution/completion-gate.ts";
import type { CompletionEvidence } from "../evolution/types.ts";
import type { AttemptResult, ExecutionAuthority, ExecutionTransition } from "../act/execution.ts";
import type { LLMProvider } from "../provider/provider.ts";

// Drive the REAL runAgent loop and assert the live no-tool-stop path routes
// through the V1 ExecutionAuthority (advanceExecution seam), rather than
// deciding lifecycle inline. Failing-first before the wiring exists.

function provider(turns: Array<Array<Record<string, unknown>>>): LLMProvider {
	let i = 0;
	return {
		type: "openai", model: "fixture",
		async *complete() {
			for (const e of turns[Math.min(i++, turns.length - 1)] ?? []) yield e as never;
			yield { type: "done", stopReason: "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;
}

/** A spy authority backed by an in-memory version counter (models the Act). */
function spyAuthority(): { authority: ExecutionAuthority; calls: AttemptResult[]; version: () => number } {
	let version = 1;
	const calls: AttemptResult[] = [];
	return {
		calls,
		version: () => version,
		authority: {
			baseVersion: () => version,
			advance(result: AttemptResult): ExecutionTransition {
				calls.push(result);
				// Mirror what a real Act-backed authority does for the transition the
				// engine must obey; bump version on a committed continue.
				if (result.kind === "verified_completion" && (result.evidence?.length ?? 0) > 0)
					return { op: "close", status: "verified", evidence: result.evidence! };
				if (result.kind === "waiting") return { op: "suspend" };
				if (result.kind === "failed" || result.kind === "guard_exhausted")
					return { op: "close", status: "failed" };
				version += 1; // continue committed a record
				return { op: "continue", reason: result.kind };
			},
		},
	};
}

const convEvidence = (over: Partial<CompletionEvidence> = {}): CompletionEvidence => ({
	evidenceComplete: true, expectedMutation: false, mutations: [],
	tests: [{ name: "r", status: "not_applicable", required: false, durationMs: 0 }],
	stopReason: "stop", userInputRequired: false, toolCallCount: 0, ...over,
});

async function drive(turns: Array<Array<Record<string, unknown>>>, evidence: CompletionEvidence[], authority?: ExecutionAuthority): Promise<EngineEvent[]> {
	const gate = createCompletionGate({ maxCorrectiveRetries: 3, collect: async ({ attempt }) => evidence[Math.min(attempt, evidence.length - 1)]! });
	const events: EngineEvent[] = [];
	for await (const ev of runAgent({
		provider: provider(turns), systemPrompt: "x", model: "fixture", maxTokens: 10, tools: [],
		executeTool: async () => ({ content: "" }),
		messages: [{ type: "user", content: "go" }],
		completionGate: gate,
		executionAuthority: authority,
	} as Parameters<typeof runAgent>[0])) events.push(ev);
	return events;
}

describe("live engine routes through ExecutionAuthority (V1.1)", () => {
	test("verified completion: authority.advance is invoked with verified_completion", async () => {
		const spy = spyAuthority();
		const events = await drive(
			[[{ type: "text", content: "4." }]],
			[convEvidence({ conversational: true } as Partial<CompletionEvidence>)],
			spy.authority,
		);
		// THE ASSERTION THAT FAILS BEFORE WIRING: the real engine must have called
		// the authority for the terminal Attempt.
		expect(spy.calls.length).toBeGreaterThanOrEqual(1);
		expect(events.some((e) => e.type === "done")).toBe(true);
	});

	test("nonterminal no-tool stop: authority.advance invoked with a continue-class result", async () => {
		const spy = spyAuthority();
		// Turn 1: continuation prose, no tool -> gate retry. Turn 2: conversational done.
		await drive(
			[
				[{ type: "text", content: "I'll continue by updating the modules." }],
				[{ type: "text", content: "Done." }],
			],
			[
				convEvidence({ continuationIntent: true } as Partial<CompletionEvidence>),
				convEvidence({ conversational: true } as Partial<CompletionEvidence>),
			],
			spy.authority,
		);
		// The first no-tool stop must have routed a continue-class result through
		// the authority (not decided inline).
		expect(spy.calls.some((c) => c.kind === "no_transition" || c.kind === "tool_progress")).toBe(true);
	});

	test("backward compatible: absent authority preserves legacy behavior (one done)", async () => {
		const events = await drive(
			[[{ type: "text", content: "4." }]],
			[convEvidence({ conversational: true } as Partial<CompletionEvidence>)],
			undefined,
		);
		expect(events.filter((e) => e.type === "done").length).toBe(1);
	});
});
