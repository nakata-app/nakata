// TRANSCRIPT ORDERING INVARIANT regression suite.
//
//   Tool/activity/reasoning events interrupt prose but must NOT split an
//   assistant sentence. The row stays live and the next text fragment resumes
//   into the SAME row, which sits ABOVE the tool/thinking cards — interleaved
//   tool turns lay out this way. A broken
//   second prose row below the tool card is a regression.
//
// These drive the real production message lifecycle in turn-state (the reducer
// the runtime feeds), NOT a view.ts adjacency/punctuation hack. If this suite
// regresses, post-tool prose will visually split mid-sentence again.

import { describe, expect, test } from "bun:test";
import type { EngineEvent } from "../agent/engine.ts";
import { engineEventToTurnEvent } from "../tui2/adapter.ts";
import { getTheme } from "../tui2/shared/theme.ts";
import { renderTranscriptRow } from "../tui2/view.ts";
import { createTurnState } from "./turn-state.ts";

const assistantText = (rows: { kind: string; content: string }[]) =>
	rows.filter((r) => r.kind === "assistant").map((r) => r.content);

describe("post-tool prose resumes into the same assistant row", () => {
	test("provider stall between Turkish text deltas adds no row or message boundary", () => {
		const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
		const events: EngineEvent[] = [
			{ type: "text", content: "Kullanmak istediğin " },
			{
				type: "lifecycle",
				lifecycle: {
					sequence: 1, at: 1, state: "provider_wait", status: "stalled",
					terminal: false, attempt: { attemptId: "a", attemptNumber: 0 },
				},
			},
			{ type: "text", content: "domain'e göre özelleştiririm. Başka biçim istersen söyle." },
			{ type: "done" },
		];
		for (const event of events) {
			const mapped = engineEventToTurnEvent(event);
			if (mapped) state.apply(mapped);
		}
		expect(state.snapshot().rows.map(row => [row.kind, row.content, row.status])).toEqual([
			["assistant", "Kullanmak istediğin domain'e göre özelleştiririm. Başka biçim istersen söyle.", "complete"],
		]);
	});

	test.each([false, true])("system notification (isError=%s) during a tool keeps the sentence intact", isError => {
		const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
		state.apply({ type: "text", content: "Kullanmak istediğin " });
		const originalId = state.snapshot().rows[0]!.id;
		state.apply({ type: "tool_start", id: "lookup", name: "Read", preview: "config.ts" });
		state.apply({ type: "system", content: "Retrying…", isError });
		state.apply({ type: "tool_finish", id: "lookup", content: "ok", isError: false });
		state.apply({ type: "thinking", content: "continue" });
		state.apply({ type: "text", content: "domain'e göre özelleştiririm." });
		state.apply({ type: "finish" });
		const rows = state.snapshot().rows;
		// One prose row: the tool/reasoning interrupt did not split the sentence.
		expect(assistantText(rows)).toEqual(["Kullanmak istediğin domain'e göre özelleştiririm."]);
		expect(rows[0]).toMatchObject({ id: originalId, status: "complete" });
		expect(rows.find(row => row.kind === "system")?.status).toBe(isError ? "error" : "complete");
		expect(rows.some(row => row.kind === "tool")).toBe(true);
		// The resumed row renders as normal prose at every width.
		const assistantRow = rows[0]!;
		for (const width of [30, 60, 120]) {
			expect(renderTranscriptRow(assistantRow, width, getTheme("graphite"))).toEqual(
				renderTranscriptRow({ ...assistantRow, content: "Kullanmak istediğin domain'e göre özelleştiririm." }, width, getTheme("graphite")),
			);
		}
		state.apply({ type: "text", content: "Yeni yanıt." });
		expect(assistantText(state.snapshot().rows)).toHaveLength(2);
	});

	test("exact repro: text delta → Search tool → continuation resumes above the tool card", () => {
		const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
		state.apply({ type: "text", content: "Önce kod tabanını inceleyip, " });
		state.apply({ type: "tool_start", id: "s1", name: "Grep", preview: "**/*.ts" });
		state.apply({ type: "tool_finish", id: "s1", content: "42 files", isError: false });
		state.apply({
			type: "text",
			content: '"selam" → disk tarama bug\'ının nereden geldiğini bulayım.',
		});

		const rows = state.snapshot().rows;
		// One prose row: the sentence is whole; the tool card stays below it.
		expect(assistantText(rows)).toEqual([
			'Önce kod tabanını inceleyip, "selam" → disk tarama bug\'ının nereden geldiğini bulayım.',
		]);
		// The Search event is still present as its own visible activity item.
		expect(rows.some((r) => r.kind === "tool" && r.name === "Grep")).toBe(true);
		// No duplicated prefix, no lost text.
		expect(assistantText(rows)[0]).toContain("\"selam\"");
	});

	test("multi-tool: all text segments merge into one row; tool cards stay in order below", () => {
		const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
		state.apply({ type: "text", content: "A " });
		state.apply({ type: "tool_start", id: "t1", name: "Read", preview: "a.ts" });
		state.apply({ type: "tool_finish", id: "t1", content: "x", isError: false });
		state.apply({ type: "text", content: "B " });
		state.apply({ type: "tool_start", id: "t2", name: "Edit", preview: "a.ts" });
		state.apply({ type: "tool_finish", id: "t2", content: "y", isError: false });
		state.apply({ type: "text", content: "C" });

		const rows = state.snapshot().rows;
		// One prose row — the sentence is never cut by a tool card.
		expect(assistantText(rows)).toEqual(["A B C"]);
		// Both tool cards remain visible in order.
		expect(rows.filter((r) => r.kind === "tool").map((r) => r.name)).toEqual(["Read", "Edit"]);
	});

	test("a failing tool keeps the sentence whole; recovery resumes in the same row", () => {
		const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
		state.apply({ type: "text", content: "Trying " });
		state.apply({ type: "tool_start", id: "e1", name: "Bash", preview: "cargo test" });
		state.apply({ type: "tool_finish", id: "e1", content: "boom", isError: true });
		state.apply({ type: "text", content: "and recovering." });

		const rows = state.snapshot().rows;
		// One prose row, no split after the failed tool.
		expect(assistantText(rows)).toEqual(["Trying and recovering."]);
		// The failed tool remains visible and marked as an error.
		const toolRow = rows.find((r) => r.kind === "tool");
		expect(toolRow?.status).toBe("error");
	});

	test("finish finalizes the row; a new user turn starts a fresh one", () => {
		const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
		state.apply({ type: "text", content: "one " });
		state.apply({ type: "tool_start", id: "t1", name: "Read" });
		state.apply({ type: "tool_finish", id: "t1", content: "ok", isError: false });
		state.apply({ type: "text", content: "two" });
		state.apply({ type: "finish" });
		state.apply({ type: "user", content: "again" });
		state.apply({ type: "text", content: "second reply" });

		const rows = state.snapshot().rows;
		// Turn-1 prose is one whole row; turn-2 reply is a separate row.
		expect(assistantText(rows)).toEqual(["one two", "second reply"]);
	});

	test("a thinking turn does not split the sentence; post-thinking text resumes above", () => {
		const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 4096 });
		state.apply({ type: "text", content: "partial " });
		state.apply({ type: "thinking", content: "new reasoning" });
		state.apply({ type: "text", content: "answer" });

		const rows = state.snapshot().rows;
		// One whole prose row; the reasoning block sits below it.
		expect(assistantText(rows)).toEqual(["partial answer"]);
	});
});
