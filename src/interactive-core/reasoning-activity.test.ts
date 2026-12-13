import { describe, expect, test } from "bun:test";
import type { TranscriptRow } from "./turn-state.ts";
import { createTurnState } from "./turn-state.ts";
import { buildActivityStream } from "../tui2/activity-model.ts";

const project = (rows: readonly TranscriptRow[]) => buildActivityStream(rows);

const thinkingRows = (rows: { kind: string }[]) =>
	rows.filter((r): r is TranscriptRow => r.kind === "thinking");
const activityRows = (rows: TranscriptRow[]) =>
	rows.filter((r) => r.kind === "tool" && r.activityPhase);

describe("ACTIVITY PRESENTATION INVARIANT: one work phase = one activity row", () => {
	test("exact repro: reasoning→search→reasoning→read→reasoning→search yields one inspection group", () => {
		const st = createTurnState({ maxRows: 100, maxLiveTextBytes: 8192 });
		st.apply({ type: "thinking", content: "Let me inspect the wire path." });
		st.apply({ type: "tool_start", id: "s1", name: "Grep", preview: "wire.send" });
		st.apply({ type: "tool_finish", id: "s1", content: "3", isError: false });
		st.apply({ type: "thinking", content: "Found candidates, reading." });
		st.apply({ type: "tool_start", id: "r1", name: "Read", preview: "src/wire.ts" });
		st.apply({ type: "tool_finish", id: "r1", content: "", isError: false });
		st.apply({ type: "thinking", content: "Need the sender too." });
		st.apply({ type: "tool_start", id: "s2", name: "Grep", preview: "wireSend" });
		st.apply({ type: "tool_finish", id: "s2", content: "1", isError: false });

		const projected = project(st.snapshot().rows);

		expect(thinkingRows(projected)).toHaveLength(0);
		expect(activityRows(projected)).toHaveLength(1);
		expect(activityRows(projected)[0]?.group).toHaveLength(3);
	});

	test("counters accumulate on the single activity (searches + reads)", () => {
		const st = createTurnState({ maxRows: 100, maxLiveTextBytes: 8192 });
		st.apply({ type: "tool_start", id: "g1", name: "Grep", preview: "foo" });
		st.apply({ type: "tool_finish", id: "g1", content: "", isError: false });
		st.apply({ type: "tool_start", id: "r1", name: "Read", preview: "a.ts" });
		st.apply({ type: "tool_finish", id: "r1", content: "", isError: false });
		st.apply({ type: "tool_start", id: "g2", name: "Grep", preview: "bar" });
		st.apply({ type: "tool_finish", id: "g2", content: "", isError: false });

		const projected = project(st.snapshot().rows);
		expect(activityRows(projected)).toHaveLength(1);
		expect(projected[0]?.group?.length).toBe(3);
	});

	test("a genuine phase transition (inspect → edit → verify) yields separate rows", () => {
		const st = createTurnState({ maxRows: 100, maxLiveTextBytes: 8192 });
		st.apply({ type: "thinking", content: "look" });
		st.apply({ type: "tool_start", id: "r1", name: "Read", preview: "a.ts" });
		st.apply({ type: "tool_finish", id: "r1", content: "", isError: false });
		st.apply({ type: "thinking", content: "now edit" });
		st.apply({ type: "tool_start", id: "e1", name: "Edit", preview: "a.ts" });
		st.apply({ type: "tool_finish", id: "e1", content: "", isError: false });
		st.apply({ type: "thinking", content: "now verify" });
		st.apply({ type: "tool_start", id: "v1", name: "Bash", preview: "cargo test" });
		st.apply({ type: "tool_finish", id: "v1", content: "ok", isError: false });

		const projected = project(st.snapshot().rows);
		expect(thinkingRows(projected)).toHaveLength(0);
		expect(activityRows(projected).map((r) => r.activityPhase)).toEqual([
			"inspect",
			"edit",
			"verify",
		]);
	});

	test("reasoning with no surrounding tools does not enter the transcript", () => {
		const st = createTurnState({ maxRows: 100, maxLiveTextBytes: 8192 });
		st.apply({ type: "thinking", content: "The system is telling me to work. Let me try." });
		st.apply({ type: "thinking", content: "Still thinking." });

		const projected = project(st.snapshot().rows);
		expect(projected).toEqual([]);
	});
});
