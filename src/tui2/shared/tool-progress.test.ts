// A big Edit/Write streams its whole file as tool-call arguments BEFORE the
// call seals. Previously the UI showed nothing for that entire window (the
// "Editing… frozen" bug). tool_progress events now drive a live "writing N
// chars" marker on the live assistant turn, cleared when the real tool card
// lands.
import { describe, expect, it } from "bun:test";
import type { EngineEvent } from "../../agent/engine.ts";
import { applyEngineEvent } from "./reducer.ts";
import type { DisplayMessage } from "./types.ts";

function apply(
	start: DisplayMessage[],
	events: EngineEvent[],
): DisplayMessage[] {
	return events.reduce((acc, ev) => applyEngineEvent(acc, ev), start);
}

describe("tool_progress → pendingTool marker", () => {
	it("shows a growing pendingTool while args stream", () => {
		const msgs = apply(
			[],
			[
				{
					type: "tool_progress",
					toolProgress: { name: "Edit", chars: 500, index: 0 },
				},
				{
					type: "tool_progress",
					toolProgress: { name: "Edit", chars: 4200, index: 0 },
				},
			],
		);
		const last = msgs.at(-1)!;
		expect(last.kind).toBe("assistant");
		if (last.kind !== "assistant") throw new Error("not assistant");
		expect(last.pendingTool).toEqual({ name: "Edit", chars: 4200 });
		expect(last.live).toBe(true);
	});

	it("clears pendingTool once the real tool call is sealed", () => {
		const msgs = apply(
			[],
			[
				{
					type: "tool_progress",
					toolProgress: { name: "Edit", chars: 4200, index: 0 },
				},
				{
					type: "tool_call",
					toolCall: {
						id: "t1",
						name: "Edit",
						input: { path: "App.tsx", edits: [] },
					},
				},
			],
		);
		const last = msgs.at(-1)!;
		// Old flow: the sealed call is its own standalone tool card.
		expect(last.kind).toBe("tool");
		if (last.kind !== "tool") throw new Error("expected tool card");
		expect(last.name).toBe("Edit");
		expect(last.status).toBe("running");
		// The write marker is gone from every assistant turn.
		expect(msgs.some((m) => m.kind === "assistant" && m.pendingTool)).toBe(
			false,
		);
	});

	it("keeps text + pendingTool on the same live turn (no split)", () => {
		const msgs = apply(
			[],
			[
				{ type: "text", content: "I'll edit the file." },
				{
					type: "tool_progress",
					toolProgress: { name: "Write", chars: 900, index: 0 },
				},
			],
		);
		const last = msgs.at(-1)!;
		if (last.kind !== "assistant") throw new Error("not assistant");
		expect(last.text).toContain("I'll edit the file.");
		expect(last.pendingTool).toEqual({ name: "Write", chars: 900 });
	});
});
