import { describe, expect, test } from "bun:test";
import type { EngineEvent } from "../agent/engine.ts";
import { engineEventToTurnEvent } from "./adapter.ts";

function ev(partial: Partial<EngineEvent> & { type: EngineEvent["type"] }): EngineEvent {
	return partial as EngineEvent;
}

describe("engineEventToTurnEvent", () => {
	test("normal mechanical lifecycle states do NOT become transcript rows", () => {
		for (const state of [
			"provider_wait",
			"streaming",
			"tool_running",
			"continuing",
			"finalizing",
			"completed",
		] as const) {
			expect(
				engineEventToTurnEvent(ev({
					type: "lifecycle",
					lifecycle: {
						sequence: 1,
						at: 1,
						state,
						terminal: state === "completed",
						attempt: { attemptId: "a", attemptNumber: 0 },
					},
				})),
			).toBeNull();
		}
	});
	test("exceptional lifecycle states surface as compact human-readable rows", () => {
		const mk = (state: string, status?: string) =>
			engineEventToTurnEvent(ev({
				type: "lifecycle",
				lifecycle: {
					sequence: 2,
					at: 2,
					state,
					...(status ? { status } : {}),
					terminal: state === "failed",
					attempt: { attemptId: "a", attemptNumber: 0 },
				} as never,
			}));
		expect(mk("provider_wait", "stalled")).toBeNull();
		expect(mk("recovering")).toEqual({
			type: "system",
			content: "Retrying…",
			isError: false,
			dismissOnEsc: true,
		});
		expect(mk("recovering", "fallback")).toEqual({
			type: "system",
			content: "Switched to a backup provider",
			isError: false,
			dismissOnEsc: true,
		});
		expect(mk("failed")).toEqual({ type: "system", content: "Run failed", isError: true });
		expect(mk("cancelled")).toEqual({
			type: "system",
			content: "Cancelled",
			isError: false,
			dismissOnEsc: true,
		});
	});
	test("waiting for background work is not a slow-provider transcript warning", () => {
		expect(engineEventToTurnEvent(ev({
			type: "lifecycle",
			lifecycle: {
				sequence: 3, at: 3, state: "finalizing", terminal: false,
				status: "stalled", reason: "waiting_background_work",
				attempt: { attemptId: "a", attemptNumber: 0 },
			},
		}))).toBeNull();
	});
	test("text/thinking map to bounded stream events", () => {
		expect(engineEventToTurnEvent(ev({ type: "text", content: "hi" }))).toEqual({
			type: "text",
			content: "hi",
		});
			expect(
			engineEventToTurnEvent(ev({ type: "thinking", content: "hmm" })),
		).toEqual({ type: "thinking", content: "hmm" });
	});

	test("empty content maps to null (no renderable delta)", () => {
		expect(engineEventToTurnEvent(ev({ type: "text", content: "" }))).toBeNull();
		expect(
			engineEventToTurnEvent(ev({ type: "thinking", content: "" })),
		).toBeNull();
	});

	test("tool_call/tool_result map to one stable per-invocation display id", () => {
		const start = engineEventToTurnEvent(
			ev({
				type: "tool_call",
				toolCall: {
					id: "t1",
					name: "Bash",
					input: { command: "bun test src/tui2/view.test.ts" },
				} as never,
			}),
		);
		expect(start).toMatchObject({
			type: "tool_start",
			name: "Bash",
			preview: "bun test src/tui2/view.test.ts",
			diff: undefined,
		});
		const finish = engineEventToTurnEvent(
			ev({
				type: "tool_result",
				toolResult: { toolCallId: "t1", content: "out", isError: true },
			}),
		);
		expect(finish).toMatchObject({ type: "tool_finish", content: "out", isError: true });
		if (start?.type !== "tool_start" || finish?.type !== "tool_finish") throw new Error("tool events were not mapped");
		expect(finish.id).toBe(start.id);
	});

	test("tool results strip the model-only untrusted-content wrapper for display", () => {
		const mapped = engineEventToTurnEvent(ev({
			type: "tool_result",
			toolResult: {
				toolCallId: "q1",
				content:
					"[EXTERNAL UNTRUSTED CONTENT from tool:AskUserQuestion]\n\nQ: Pick one\nA: First\n\n[END EXTERNAL UNTRUSTED CONTENT]",
				isError: false,
			},
		}));
		expect(mapped).toEqual({
			type: "tool_finish",
			id: "q1",
			content: "Q: Pick one\nA: First",
			isError: false,
		});
	});

	test("edit tool calls carry the legacy +/- preview", () => {
		const mapped = engineEventToTurnEvent(
			ev({
				type: "tool_call",
				toolCall: {
					id: "e1",
					name: "Edit",
					input: { file_path: "a.ts", old_string: "old", new_string: "new" },
				} as never,
			}),
		);
		expect(mapped).toMatchObject({
			type: "tool_start",
			diff: "-old\n+new",
		});
	});

	test("update_plan preserves the full legacy todo list", () => {
		const mapped = engineEventToTurnEvent(
			ev({
				type: "tool_call",
				toolCall: {
					id: "plan-1",
					name: "update_plan",
					input: {
						plan: [
							{ step: "Find the parity gap", status: "completed" },
							{ step: "Fix the terminal", status: "in_progress" },
							{ step: "Verify PTY", status: "pending" },
						],
					},
				} as never,
			}),
		);
		expect(mapped).toMatchObject({
			type: "tool_start",
			planItems: [
				{ text: "Find the parity gap", status: "completed" },
				{ text: "Fix the terminal", status: "in_progress" },
				{ text: "Verify PTY", status: "pending" },
			],
		});
	});

	test("tool_progress/usage/turn_done/turn_started are non-renderable", () => {
		expect(
			engineEventToTurnEvent(ev({ type: "tool_progress", toolProgress: { name: "Edit", chars: 3, index: 0 } })),
		).toBeNull();
		expect(engineEventToTurnEvent(ev({ type: "usage" }))).toBeNull();
		expect(engineEventToTurnEvent(ev({ type: "turn_done" }))).toBeNull();
		expect(engineEventToTurnEvent(ev({ type: "turn_started" }))).toBeNull();
	});

	test("error and done map to system rows", () => {
		expect(
			engineEventToTurnEvent(ev({ type: "error", error: "boom" })),
		).toEqual({ type: "system", content: "error: boom", isError: true });
		expect(
			engineEventToTurnEvent(ev({ type: "done", completionMessage: "ok" })),
		).toEqual({ type: "system", content: "ok", isError: false });
		expect(engineEventToTurnEvent(ev({ type: "done" }))).toEqual({
			type: "finish",
		});
	});

	test("steered maps to a steered user row (not a grey system line)", () => {
		expect(
			engineEventToTurnEvent(ev({ type: "steered", content: "queued" })),
		).toEqual({ type: "user", content: "queued", steered: true });
	});

	test("tool_output maps to a live streaming chunk (null when empty)", () => {
		expect(
			engineEventToTurnEvent(
				ev({ type: "tool_output", toolOutput: { toolCallId: "t1", chunk: "line\n" } }),
			),
		).toEqual({ type: "tool_output", id: "t1", chunk: "line\n" });
		expect(
			engineEventToTurnEvent(
				ev({ type: "tool_output", toolOutput: { toolCallId: "t1", chunk: "" } }),
			),
		).toBeNull();
	});
});
