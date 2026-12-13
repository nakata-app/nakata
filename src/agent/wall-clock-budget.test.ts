import { describe, expect, test } from "bun:test";
import type { CompletionEvent, CompletionRequest, ConversationMessage, ToolCall } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { runAgent } from "./engine.ts";
import {
	createToolDeadlineSignal,
	createWallClockBudget,
	evaluateWallClockBudget,
	formatDurationCompact,
} from "./wall-clock-budget.ts";

describe("wall-clock-budget helpers", () => {
	test("formatDurationCompact renders seconds, minutes, and hours concisely", () => {
		expect(formatDurationCompact(0)).toBe("0s");
		expect(formatDurationCompact(45_000)).toBe("45s");
		expect(formatDurationCompact(120_000)).toBe("2m");
		expect(formatDurationCompact(155_000)).toBe("2m 35s");
		expect(formatDurationCompact(3_600_000)).toBe("1h");
		expect(formatDurationCompact(5_400_000)).toBe("1h 30m");
	});

	test("disables pacing and finalization for tiny budgets (<60s)", () => {
		const budget = createWallClockBudget(10_000, 1_000);
		expect(budget).not.toBeNull();
		expect(budget!.pacingEnabled).toBe(false);
		expect(budget!.finalizeEnabled).toBe(false);
		expect(evaluateWallClockBudget(budget, 9_500)).toBeNull();
	});

	test("fires 50%, 75%, 90% checkpoints once each and enters one-way finalization", () => {
		const start = 1_000_000;
		const total = 1_000_000; // 1000s (~16m 40s), reserve = 45s
		const budget = createWallClockBudget(total, start)!;
		expect(budget.pacingEnabled).toBe(true);
		expect(budget.finalizeEnabled).toBe(true);
		expect(budget.finalizeReserveMs).toBe(45_000);

		expect(evaluateWallClockBudget(budget, start + 490_000)).toBeNull();

		const c50 = evaluateWallClockBudget(budget, start + 500_000);
		expect(c50?.kind).toBe("checkpoint");
		expect(c50?.level).toBe(50);
		expect(evaluateWallClockBudget(budget, start + 600_000)).toBeNull();

		const c75 = evaluateWallClockBudget(budget, start + 760_000);
		expect(c75?.kind).toBe("checkpoint");
		expect(c75?.level).toBe(75);
		expect(evaluateWallClockBudget(budget, start + 800_000)).toBeNull();

		const c90 = evaluateWallClockBudget(budget, start + 910_000);
		expect(c90?.kind).toBe("checkpoint");
		expect(c90?.level).toBe(90);
		expect(evaluateWallClockBudget(budget, start + 920_000)).toBeNull();

		const fin = evaluateWallClockBudget(budget, start + 960_000);
		expect(fin?.kind).toBe("finalize");
		expect(budget.finalizing).toBe(true);
		expect(evaluateWallClockBudget(budget, start + 980_000)).toBeNull();
	});

	test("jumps straight to highest crossed milestone without spamming lower levels", () => {
		const start = 10_000;
		const budget = createWallClockBudget(1_000_000, start)!;
		const decision = evaluateWallClockBudget(budget, start + 910_000);
		expect(decision?.kind).toBe("checkpoint");
		expect(decision?.level).toBe(90);
		expect(budget.warned50).toBe(true);
		expect(budget.warned75).toBe(true);
		expect(budget.warned90).toBe(true);
		expect(evaluateWallClockBudget(budget, start + 915_000)).toBeNull();
	});

	test("createToolDeadlineSignal distinguishes deadline timeout from caller abort", async () => {
		const caller = new AbortController();
		const handle = createToolDeadlineSignal(Date.now() + 25, caller.signal);
		expect(handle.expiredBeforeStart).toBe(false);
		expect(handle.timedOut()).toBe(false);
		await new Promise((r) => setTimeout(r, 45));
		expect(handle.signal?.aborted).toBe(true);
		expect(handle.timedOut()).toBe(true);
		handle.cleanup();

		const caller2 = new AbortController();
		const handle2 = createToolDeadlineSignal(Date.now() + 10_000, caller2.signal);
		caller2.abort();
		expect(handle2.signal?.aborted).toBe(true);
		expect(handle2.timedOut()).toBe(false);
		handle2.cleanup();
	});
});

describe("runAgent wall-clock pacing and finalization integration", () => {
	test("injects checkpoints and disables tools in finalization pass for clean completion", async () => {
		const seenRequests: CompletionRequest[] = [];
		let callIdx = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "fixture",
			async *complete(req): AsyncGenerator<CompletionEvent> {
				seenRequests.push({
					...req,
					messages: [...req.messages],
					tools: [...req.tools],
				});
				callIdx++;
				if (callIdx === 1) {
					yield {
						type: "tool_call",
						toolCall: { id: "t1", name: "SlowTool", input: { step: 1 } },
					};
					yield { type: "done", stopReason: "tool_calls" };
					return;
				}
				if (callIdx === 2) {
					yield {
						type: "tool_call",
						toolCall: { id: "t2", name: "SlowTool", input: { step: 2 } },
					};
					yield { type: "done", stopReason: "tool_calls" };
					return;
				}
				yield { type: "text", content: "Saved working state and wrapped up cleanly." };
				yield { type: "done", stopReason: "stop" };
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

		const events: Array<{ type: string; error?: string }> = [];
		const messages: ConversationMessage[] = [{ type: "user", content: "solve task" }];
		for await (const ev of runAgent({
			provider,
			systemPrompt: "sys",
			model: "fixture",
			maxTokens: 256,
			tools: [{ name: "SlowTool", description: "slow", parametersJsonSchema: { type: "object" } }],
			messages,
			maxMs: 260,
			wallClockBudgetOptions: { minPacingMs: 50, minFinalizeMs: 100, finalizeReserveMs: 65 },
			executeTool: async (call: ToolCall) => {
				const step = (call.input as { step?: number }).step;
				await new Promise((r) => setTimeout(r, step === 1 ? 140 : 65));
				return { content: "ok" };
			},
		})) {
			events.push(ev);
		}

		expect(events.some((e) => e.type === "done")).toBe(true);
		expect(events.some((e) => e.type === "error")).toBe(false);
		expect(seenRequests.length).toBe(3);

		// Turn 2 saw a pacing checkpoint (~50%+ elapsed after first 100ms tool).
		const turn2Systems = seenRequests[1]!.messages
			.filter((m) => m.type === "system")
			.map((m) => String(m.content));
		expect(turn2Systems.some((s) => s.includes("Time budget"))).toBe(true);

		// Turn 3 entered one-way finalization (~40ms remaining <= 60ms reserve): tools suppressed.
		const turn3Req = seenRequests[2]!;
		const turn3Systems = turn3Req.messages
			.filter((m) => m.type === "system")
			.map((m) => String(m.content));
		expect(turn3Systems.some((s) => s.includes("Tools are now disabled"))).toBe(true);
		expect(turn3Req.tools.length === 0 || turn3Req.toolChoice === "none").toBe(true);
	});

	test("stops with time-limit error when deadline expires before or during tool turn", async () => {
		const provider: LLMProvider = {
			type: "openai",
			model: "fixture",
			async *complete(): AsyncGenerator<CompletionEvent> {
				yield {
					type: "tool_call",
					toolCall: { id: "t-slow", name: "HangTool", input: {} },
				};
				yield { type: "done", stopReason: "tool_calls" };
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

		const events: Array<{ type: string; error?: string }> = [];
		for await (const ev of runAgent({
			provider,
			systemPrompt: "sys",
			model: "fixture",
			maxTokens: 256,
			tools: [{ name: "HangTool", description: "hang", parametersJsonSchema: { type: "object" } }],
			messages: [{ type: "user", content: "run" }],
			maxMs: 40,
			executeTool: async () => {
				await new Promise((r) => setTimeout(r, 80));
				return { content: "late" };
			},
		})) {
			events.push(ev);
		}

		const err = events.find((e) => e.type === "error");
		expect(err?.error).toContain("time limit (40ms) exceeded");
		expect(events.some((e) => e.type === "done")).toBe(false);
	});
});
