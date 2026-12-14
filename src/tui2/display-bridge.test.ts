import { describe, expect, test } from "bun:test";
import type { createTurnState } from "../interactive-core/turn-state.ts";
import { applyDisplayMessage, boundDisplayMessage } from "./display-bridge.ts";
import { DISPLAY_STREAM_CHARS } from "./shared/reducer.ts";
import type { DisplayMessage } from "./shared/types.ts";

type TurnState = ReturnType<typeof createTurnState>;

function recorder(): { state: TurnState; events: unknown[] } {
	const events: unknown[] = [];
	const state = {
		apply(event: unknown) {
			events.push(event);
			return events.length;
		},
	} as unknown as TurnState;
	return { state, events };
}

describe("boundDisplayMessage", () => {
	const long = `${"a".repeat(DISPLAY_STREAM_CHARS)}TAIL`;

	test("keeps the newest DISPLAY_STREAM_CHARS of every text-bearing kind", () => {
		for (const kind of ["user", "assistant", "thinking", "system"] as const) {
			const bounded = boundDisplayMessage({ kind, text: long } as DisplayMessage) as { text: string };
			expect(bounded.text.length).toBe(DISPLAY_STREAM_CHARS);
			expect(bounded.text.endsWith("TAIL")).toBe(true);
		}
		const tool = boundDisplayMessage({ kind: "tool", id: "t", name: "Bash", status: "ok", preview: "ls", result: long });
		expect((tool as { result?: string }).result?.length).toBe(DISPLAY_STREAM_CHARS);
	});

	test("does not mutate the input and leaves other kinds alone", () => {
		const input: DisplayMessage = { kind: "user", text: long };
		boundDisplayMessage(input);
		expect(input.text).toBe(long);
		const activity: DisplayMessage = { kind: "activity", text: long };
		expect(boundDisplayMessage(activity)).toBe(activity);
		const noResult: DisplayMessage = { kind: "tool", id: "t", name: "Read", status: "running", preview: "x" };
		expect((boundDisplayMessage(noResult) as { result?: string }).result).toBeUndefined();
	});
});

describe("applyDisplayMessage", () => {
	test("replays an assistant turn as thinking, text, each tool start/finish, then finish", () => {
		const { state, events } = recorder();
		applyDisplayMessage(state, {
			kind: "assistant",
			text: "done",
			thinking: "plan",
			createdAt: 7,
			tools: [
				{ id: "a", name: "Read", status: "ok", preview: "f.ts", result: "body" },
				{ id: "b", name: "Bash", status: "error", preview: "false" },
			],
		} as DisplayMessage);
		expect(events).toEqual([
			{ type: "thinking", content: "plan", createdAt: 7 },
			{ type: "text", content: "done", createdAt: 7 },
			{ type: "tool_start", id: "a", name: "Read", preview: "f.ts", diff: undefined },
			{ type: "tool_finish", id: "a", content: "body", isError: false },
			{ type: "tool_start", id: "b", name: "Bash", preview: "false", diff: undefined },
			{ type: "tool_finish", id: "b", content: "", isError: true },
			{ type: "finish" },
		]);
	});

	test("an assistant turn without text or thinking still closes with finish", () => {
		const { state, events } = recorder();
		applyDisplayMessage(state, { kind: "assistant", text: "" });
		expect(events).toEqual([{ type: "finish" }]);
	});

	test("maps the remaining kinds one to one", () => {
		const { state, events } = recorder();
		applyDisplayMessage(state, { kind: "user", text: "hi", createdAt: 1 });
		applyDisplayMessage(state, { kind: "thinking", text: "hmm" });
		applyDisplayMessage(state, { kind: "activity", text: "reading", phase: "investigating", importance: "quiet", createdAt: 2 } as DisplayMessage);
		applyDisplayMessage(state, { kind: "tool", id: "t", name: "Edit", status: "ok", preview: "x.ts", result: "ok", diff: "+a" });
		applyDisplayMessage(state, { kind: "system", text: "note", createdAt: 3 } as DisplayMessage);
		expect(events).toEqual([
			{ type: "user", content: "hi", createdAt: 1 },
			{ type: "thinking", content: "hmm" },
			{ type: "finish" },
			{ type: "activity", message: "reading", phase: "investigating", importance: "quiet", createdAt: 2 },
			{ type: "tool_start", id: "t", name: "Edit", preview: "x.ts", diff: "+a" },
			{ type: "tool_finish", id: "t", content: "ok", isError: false },
			{ type: "system", content: "note", isError: false, createdAt: 3 },
		]);
	});

	test("grouped rows are not replayed", () => {
		const { state, events } = recorder();
		applyDisplayMessage(state, { kind: "toolGroup", name: "Read", status: "ok", previews: [], count: 0, id: "g" });
		expect(events).toEqual([]);
	});
});
