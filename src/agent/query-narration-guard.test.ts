import { describe, expect, test } from "bun:test";
import type { ToolCall } from "../types/core.ts";
import { StreamingText } from "../utils/streaming-text.ts";
import { ACTIVITY_NARRATION_MAX_CHARS } from "./activity.ts";
import { StreamGuard } from "./output-guard.ts";
import type { QueryTurnState } from "./query-finalize.ts";
import { createQueryStreamGuard, toolCallPreviewArg } from "./query-narration-guard.ts";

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
});
