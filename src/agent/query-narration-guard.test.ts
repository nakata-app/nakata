import { describe, expect, test } from "bun:test";
import type { ConversationMessage, ToolCall } from "../types/core.ts";
import { StreamingText } from "../utils/streaming-text.ts";
import { ACTIVITY_NARRATION_MAX_CHARS } from "./activity.ts";
import { REDACTION_MARK, StreamGuard } from "./output-guard.ts";
import { handleQueryDone, handleQueryError, type QueryTurnState } from "./query-finalize.ts";
import { createQueryStreamGuard, toolCallPreviewArg } from "./query-narration-guard.ts";
import { SECRET_MARK } from "./secret-guard.ts";

function makeGuard(guardedPrompt = "") {
	const accumulatedText = new StreamingText();
	const turn: QueryTurnState = {
		streamGuard: new StreamGuard(guardedPrompt),
		assistantPersistedThisTurn: false,
		completedAssistantTextForMemory: "",
	};
	const guard = createQueryStreamGuard({
		guardedPrompt,
		renderedCorrectionContext: "",
		turn,
		accumulatedText,
	});
	return { guard, turn, accumulatedText };
}

describe("query-narration-guard", () => {
	test("holds short complete sentence narration and emits activity row on tool_call", () => {
		const { guard } = makeGuard();
		const chunk = guard.processTextChunk("Checking the config file now.");
		expect(chunk.released).toBeNull();
		expect(chunk.emittedContent).toBe("");

		const call: ToolCall = { id: "c1", name: "Read", input: { path: "src/index.ts" } };
		const res = guard.processToolCall(call);
		expect(res.narration?.type).toBe("activity");
		if (res.narration?.type === "activity") {
			expect(res.narration.activity?.message).toBe("Checking the config file now.");
		}
		expect(guard.persistedActivitySegments()?.segments.length).toBe(1);
	});

	test("releases mid-sentence buffer as plain text instead of splitting across a tool card", () => {
		const { guard } = makeGuard();
		guard.processTextChunk("Opening the file because");
		const res = guard.processToolCall({ id: "c2", name: "Read", input: { path: "a.ts" } });
		expect(res.narration).toEqual({ type: "text", content: "Opening the file because" });
		expect(guard.persistedActivitySegments()).toBeUndefined();
	});

	test("latches narration off after exceeding cap until next tool boundary", () => {
		const { guard } = makeGuard();
		guard.processTextChunk("Short start. ");
		const overflow = guard.processTextChunk("x".repeat(ACTIVITY_NARRATION_MAX_CHARS));
		expect(overflow.released?.type).toBe("text");

		// Subsequent tiny chunk in the same streaming phase must stream straight through.
		const tail = guard.processTextChunk("tail.");
		expect(tail.emittedContent).toBe("tail.");

		// Tool boundary lifts latch so next narration can buffer again.
		const boundary = guard.processToolCall({ id: "c3", name: "Edit", input: { path: "b.ts" } });
		expect(boundary.narration).toBeNull();
		const fresh = guard.processTextChunk("Next step.");
		expect(fresh.emittedContent).toBe("");
	});

	test("preserves recovering phase across turn boundary after tool error and deep-sanitizes secrets", () => {
		const { guard } = makeGuard();
		guard.markToolError();
		guard.resetTurnNarration();
		guard.processTextChunk("Retrying with fixed arguments.");
		// Unknown tool name produces no new phase, so `recovering` stays active.
		const res = guard.processToolCall({
			id: "c4",
			name: "CustomNoPhaseTool",
			input: { nested: { token: "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234" } },
		});
		expect(res.narration?.type).toBe("activity");
		if (res.narration?.type === "activity") {
			expect(res.narration.activity?.phase).toBe("recovering");
		}
		expect(JSON.stringify(res.sanitizedCall)).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwxyz1234");
	});

	test("toolCallPreviewArg prefers command over other string fields", () => {
		expect(
			toolCallPreviewArg({ id: "1", name: "Bash", input: { cwd: "/tmp", command: "bun test" } }),
		).toBe("bun test");
		expect(
			toolCallPreviewArg({ id: "2", name: "Read", input: { path: "README.md" } }),
		).toBe("README.md");
	});

	test("guardValue preserves identity on clean objects and detects in-place mutation or prompt changes", () => {
		const { guard } = makeGuard("alpha beta gamma delta epsilon zeta eta theta");
		const msg: ConversationMessage = { type: "assistant", content: "Clean reply." };
		const first = guard.guardValue(msg);
		expect(first).toBe(msg);
		const second = guard.guardValue(msg);
		expect(second).toBe(msg);

		// In-place mutation must invalidate cached clean status.
		msg.content = "Secret sk-proj-" + "A".repeat(32);
		const afterMutation = guard.guardValue(msg) as ConversationMessage;
		expect(afterMutation).not.toBe(msg);
		expect(afterMutation.content).toContain(SECRET_MARK);

		// Different guardedPrompt must re-evaluate cached clean object.
		const otherGuard = createQueryStreamGuard({
			guardedPrompt: "one two three four five six seven eight",
			renderedCorrectionContext: "",
			turn: {
				streamGuard: new StreamGuard("one two three four five six seven eight"),
				assistantPersistedThisTurn: false,
				completedAssistantTextForMemory: "",
			},
			accumulatedText: new StreamingText(),
		});
		const cleanForFirst: ConversationMessage = {
			type: "assistant",
			content: "one two three four five six seven eight",
		};
		expect(guard.guardValue(cleanForFirst)).toBe(cleanForFirst);
		const leakedForOther = otherGuard.guardValue(cleanForFirst) as ConversationMessage;
		expect(leakedForOther.content).toBe(REDACTION_MARK);
	});

	test("handleQueryDone and handleQueryError skip historical non-assistant tool_results while guarding current-turn messages", async () => {
		const prompt = "one two three four five six seven eight";
		const secret = `sk-proj-${"B".repeat(32)}`;
		const historicalTool: ConversationMessage = {
			type: "tool_result",
			toolCallId: "t-old",
			toolName: "Read",
			content: "historical payload",
		};
		const currentTool: ConversationMessage = {
			type: "tool_result",
			toolCallId: "t-new",
			toolName: "Read",
			content: `leaked key ${secret}`,
		};
		const currentAssistant: ConversationMessage = {
			type: "assistant",
			content: "one two three four five six seven eight",
		};

		const { guard, turn, accumulatedText } = makeGuard(prompt);
		const doneEvent = {
			type: "done" as const,
			stopReason: "end_turn" as const,
			messages: [historicalTool, currentTool, currentAssistant],
		};
		for await (const _ of handleQueryDone({
			event: doneEvent,
			opts: {
				provider: { type: "openai", model: "m" } as never,
				model: "m",
				systemPrompt: prompt,
				maxTokens: 256,
				tools: [],
				executeTool: async () => ({ content: "" }),
				messages: [historicalTool],
			},
			turn,
			accumulatedText,
			accumulatedThinking: new StreamingText(),
			pendingToolCalls: [],
			guardedPrompt: prompt,
			drainGreetingFilter: guard.drainGreetingFilter,
			guardPersisted: guard.guardPersisted,
			guardValue: guard.guardValue,
			guardedToolCalls: () => [],
			turnStart: performance.now(),
			gitBaseline: null,
			actMirror: null,
			evolutionObserver: null,
			finishEpisode: async () => {},
			injection: { flagged: false },
			originalUserText: undefined,
			retrievedMemoryIdsForFeedback: [],
		})) {
			// consume
		}
		expect(doneEvent.messages[0]).toBe(historicalTool);
		expect((doneEvent.messages[1] as { content: string }).content).toContain(SECRET_MARK);
		expect((doneEvent.messages[2] as { content: string }).content).toBe(REDACTION_MARK);

		const errorEvent = {
			type: "error" as const,
			error: "failed",
			messages: [historicalTool, currentTool],
		};
		for await (const _ of handleQueryError({
			event: errorEvent,
			opts: {
				provider: { type: "openai", model: "m" } as never,
				model: "m",
				systemPrompt: prompt,
				maxTokens: 256,
				tools: [],
				executeTool: async () => ({ content: "" }),
				messages: [historicalTool],
			},
			turn,
			accumulatedText,
			accumulatedThinking: new StreamingText(),
			pendingToolCalls: [],
			guardedPrompt: prompt,
			drainGreetingFilter: guard.drainGreetingFilter,
			guardPersisted: guard.guardPersisted,
			guardValue: guard.guardValue,
			guardError: guard.guardError,
			evolutionObserver: null,
			finishEpisode: async () => {},
		})) {
			// consume
		}
		expect(errorEvent.messages[0]).toBe(historicalTool);
		expect((errorEvent.messages[1] as { content: string }).content).toContain(SECRET_MARK);
	});
});
