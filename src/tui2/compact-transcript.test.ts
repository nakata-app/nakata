import { describe, expect, test } from "bun:test";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { engineEventToTurnEvent } from "./adapter.ts";
import { restoreCompletedCompactRow } from "./compact-transcript.ts";

describe("compact transcript parity", () => {
	test("restores the completed Compact action after the compacted session clears rows", () => {
		const state = createTurnState({
			maxRows: 20,
			maxLiveTextBytes: 1_000,
			now: () => 20_000,
		});

		state.apply({ type: "user", content: "old context" });
		state.clear();
		restoreCompletedCompactRow(state, {
			id: "compact-1",
			startedAt: 11_900,
			content: "Context compacted.",
		});

		expect(state.snapshot().rows).toMatchObject([
			{
				kind: "tool",
				name: "Compact",
				status: "complete",
				content: "Context compacted.",
				createdAt: 11_900,
			},
		]);
	});

	test("auto-compact tool result settles the live Compact row", () => {
		const state = createTurnState({
			maxRows: 20,
			maxLiveTextBytes: 1_000,
		});
		const events = [
			{
				type: "tool_call" as const,
				toolCall: {
					id: "auto-compact-1",
					name: "Compact",
					input: { preview: "Compacting…" },
				},
			},
			{
				type: "tool_result" as const,
				toolResult: {
					toolCallId: "auto-compact-1",
					content: "Context compacted.",
					isError: false,
				},
			},
		];

		for (const event of events) {
			const turn = engineEventToTurnEvent(event);
			if (turn) state.apply(turn);
		}

		expect(state.snapshot().rows).toMatchObject([
			{ name: "Compact", status: "complete", content: "Context compacted." },
		]);
	});
});
