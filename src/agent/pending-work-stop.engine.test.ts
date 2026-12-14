import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearModeOverride, setModeOverride } from "../permission/mode.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { setTodos } from "../tools/todo-write.ts";
import type { ToolCall } from "../types/core.ts";
import { combineReasons, composeStopOutcome, pendingWorkReason } from "./pending-work-stop.ts";
import { runQuery } from "./query.ts";
import { testTamperReason } from "./test-tamper.ts";
import { finalizeTurn } from "./turn-finalize.ts";
import { createTurnGuardState, type TurnGuardState } from "./turn-guard.ts";

// Drives the real finalize path with the same stop-hook composition query.ts uses,
// so the queue check is proven where it actually decides whether a turn ends.
async function endTurnWith(
	guard: TurnGuardState,
	assistantText = "Done with this step. Shall I continue?",
	toolCalls: ToolCall[] = [],
) {
	const opts = {
		stopHook: async ({ stopHookActive }: { stopHookActive: boolean }) =>
			composeStopOutcome(
				stopHookActive ? null : combineReasons(pendingWorkReason(), testTamperReason(toolCalls)),
				undefined,
			),
	} as never;
	const events: unknown[] = [];
	const messages: unknown[] = [];
	const generator = finalizeTurn({
		opts,
		messages: messages as never,
		deadline: null,
		totalUsage: {} as never,
		lastInput: 0,
		guard,
		MAX_EMPTY_STOP_PROVIDER_RECOVERIES: 2,
		effectiveEmptyLimit: 2,
		deferredSteering: undefined,
		trySteer: () => false,
		emitLifecycle: (() => {}) as never,
		attemptMetadata: {} as never,
		assistantText,
		endTurn: true,
		truncatedByBudget: false,
		postToolThinking: "",
		thinkingCapped: false,
		stopReason: "completed",
	});
	while (true) {
		const step = await generator.next();
		if (step.done) return { result: step.value, events, messages };
		events.push(step.value);
	}
}

describe("queue-aware turn finalization", () => {
	beforeEach(() => setTodos([]));

	test("an open plan item keeps the run going instead of ending it", async () => {
		setTodos([{ id: "1", content: "finish the migration", status: "pending" }] as never);
		const { result, events, messages } = await endTurnWith(createTurnGuardState(4096));
		expect(result).toBe("continue");
		expect(events).toContainEqual({ type: "turn_done" });
		const injected = messages.filter((m) => (m as { type: string }).type === "system");
		expect(injected).toHaveLength(1);
		expect((injected[0] as { content: string }).content).toContain("Queued work remains");
	});

	test("the second pass yields, so the run cannot loop on the same queue", async () => {
		setTodos([{ id: "1", content: "finish the migration", status: "in_progress" }] as never);
		const guard = createTurnGuardState(4096);
		expect((await endTurnWith(guard)).result).toBe("continue");
		expect((await endTurnWith(guard)).result).toBe("return");
	});

	test("a completed plan ends the turn normally", async () => {
		setTodos([{ id: "1", content: "finish the migration", status: "completed" }] as never);
		const { result, messages } = await endTurnWith(createTurnGuardState(4096));
		expect(result).toBe("return");
		expect(messages.some((m) => String((m as { content?: string }).content ?? "").includes("Queued work remains"))).toBe(false);
	});
});

describe("test-aware turn finalization", () => {
	beforeEach(() => setTodos([]));

	const editedTest: ToolCall[] = [{ id: "t1", name: "Edit", input: { file_path: "src/tools/grep.test.ts" } }];

	test("a turn that edited a test is asked to justify it before ending", async () => {
		const { result, messages } = await endTurnWith(createTurnGuardState(4096), "All tests pass.", editedTest);
		expect(result).toBe("continue");
		const injected = messages.filter((m) => (m as { type: string }).type === "system");
		expect(String((injected[0] as { content: string }).content)).toContain("Test files changed in this turn");
	});

	test("the second pass yields, so a test edit cannot loop the run", async () => {
		const guard = createTurnGuardState(4096);
		expect((await endTurnWith(guard, "All tests pass.", editedTest)).result).toBe("continue");
		expect((await endTurnWith(guard, "All tests pass.", editedTest)).result).toBe("return");
	});

	test("a turn with no test edits ends normally even when it claims success", async () => {
		const { result, messages } = await endTurnWith(createTurnGuardState(4096), "All tests pass.", []);
		expect(result).toBe("return");
		expect(messages.some((m) => String((m as { content?: string }).content ?? "").includes("Test files changed"))).toBe(false);
	});

	test("an open queue and an edited test both reach the model in one reason", async () => {
		setTodos([{ id: "1", content: "fix the parser", status: "pending" }] as never);
		const { result, messages } = await endTurnWith(createTurnGuardState(4096), "All tests pass.", editedTest);
		expect(result).toBe("continue");
		const content = String((messages.find((m) => (m as { type: string }).type === "system") as { content: string }).content);
		expect(content).toContain("Queued work remains");
		expect(content).toContain("Test files changed in this turn");
	});
});

describe("runQuery wired stopHook keeps driving open plans", () => {
	beforeEach(() => setTodos([]));
	afterEach(() => {
		setTodos([]);
		clearModeOverride();
	});

	test("blocks premature stop when open plan items exist and drives through multi-step tool progress", async () => {
		setModeOverride("plan");
		setTodos([
			{ id: "1", content: "step one", status: "in_progress" },
			{ id: "2", content: "step two", status: "pending" },
		] as never);
		let turn = 0;
		const seenSystemPrompts: string[] = [];
		const provider: LLMProvider = {
			type: "openai",
			model: "gpt-5.6-sol",
			async *complete(req) {
				turn++;
				const sysMsgs = req.messages
					.filter((m) => m.type === "system")
					.map((m) => String(m.content));
				seenSystemPrompts.push(...sysMsgs);
				if (turn === 1) {
					// Premature stop with 2 open plan items.
					yield { type: "text", content: "Here are my 2 planned steps." };
					yield { type: "done", stopReason: "end_turn", endTurn: true };
					return;
				}
				if (turn === 2) {
					// Execute step 1 via a tool call (resets stopHookActive!).
					yield {
						type: "tool_call",
						toolCall: {
							id: "call-1",
							name: "StepTool",
							input: { step: 1 },
						},
					};
					yield { type: "done", stopReason: "tool_use" };
					return;
				}
				if (turn === 3) {
					// Premature stop again after completing step 1 while step 2 is still pending.
					yield { type: "text", content: "Step one done." };
					yield { type: "done", stopReason: "end_turn", endTurn: true };
					return;
				}
				// Final turn completes step 2 and finishes cleanly.
				setTodos([
					{ id: "1", content: "step one", status: "completed" },
					{ id: "2", content: "step two", status: "completed" },
				] as never);
				yield { type: "text", content: "Both steps completed." };
				yield { type: "done", stopReason: "end_turn", endTurn: true };
			},
			async completeSync() {
				return "";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["gpt-5.6-sol"];
			},
		};
		const events: unknown[] = [];
		for await (const ev of runQuery({
			provider,
			systemPrompt: "sys",
			model: provider.model,
			maxTokens: 256,
			tools: [
				{
					name: "StepTool",
					description: "run step",
					parametersJsonSchema: { type: "object", properties: {} },
				},
			],
			executeTool: async () => {
				setTodos([
					{ id: "1", content: "step one", status: "completed" },
					{ id: "2", content: "step two", status: "in_progress" },
				] as never);
				return { content: "step 1 ok" };
			},
			messages: [{ type: "user", content: "execute the plan" }],
			maxTurns: 8,
			corrections: { enabled: false },
			evolution: { enabled: false },
		})) {
			events.push(ev);
		}
		expect(turn).toBe(4);
		expect(seenSystemPrompts.some((s) => s.includes("Exit plan mode and execute now."))).toBe(true);
		expect(seenSystemPrompts.some((s) => s.includes('Continue with "step two"'))).toBe(true);
		expect(events.some((e) => (e as { type: string }).type === "done")).toBe(true);
	});
});

// The todo store is process-global and every test file shares one process, so a
// plan left behind here would appear in another file's context assertions.
afterAll(() => setTodos([]));
