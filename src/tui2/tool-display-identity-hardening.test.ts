import { expect, test } from "bun:test";
import type { EngineEvent } from "../agent/engine.ts";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { engineEventToTurnEvent } from "./adapter.ts";

function apply(state: ReturnType<typeof createTurnState>, event: EngineEvent): void {
	const mapped = engineEventToTurnEvent(event);
	if (mapped) state.apply(mapped);
}

function call(id: string, path: string): EngineEvent {
	return {
		type: "tool_call",
		toolCall: { id, name: "Read", input: { file_path: path } },
	};
}

function result(id: string, content: string): EngineEvent {
	return {
		type: "tool_result",
		toolResult: { toolCallId: id, content, isError: false },
	};
}

test("provider tool ids reused on later turns cannot overwrite old transcript rows", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 4096 });

	state.apply({ type: "user", content: "first" });
	apply(state, call("call_0", "first.ts"));
	apply(state, result("call_0", "first-result"));

	state.apply({ type: "user", content: "second" });
	apply(state, call("call_0", "second.ts"));
	apply(state, result("call_0", "second-result"));

	const tools = state.snapshot().rows.filter((row) => row.kind === "tool");
	expect(tools).toHaveLength(2);
	expect(tools[0]?.id).not.toBe(tools[1]?.id);
	expect(tools.map((row) => row.preview)).toEqual(["first.ts", "second.ts"]);
	expect(tools.map((row) => row.content)).toEqual(["first-result", "second-result"]);
});

test("live output and final result retain one synthetic display identity", () => {
	const start = engineEventToTurnEvent(call("same", "x.ts"));
	const output = engineEventToTurnEvent({
		type: "tool_output",
		toolOutput: { toolCallId: "same", chunk: "partial" },
	});
	const finish = engineEventToTurnEvent(result("same", "done"));

	expect(start?.type).toBe("tool_start");
	expect(output?.type).toBe("tool_output");
	expect(finish?.type).toBe("tool_finish");
	if (start?.type !== "tool_start" || output?.type !== "tool_output" || finish?.type !== "tool_finish") return;
	expect(output.id).toBe(start.id);
	expect(finish.id).toBe(start.id);
});
