// Unit tests for the interleaved reducer: a tool call renders as its OWN
// standalone transcript row BETWEEN assistant text blocks, so the flow reads
// text → tool-card → text. The tool card is transparent to
// the live turn, so text after the tool rejoins the same paragraph (commit
// bc6f334 "tool cards don't seal live turn"). Tool results update their
// standalone row by id.

import { describe, expect, it } from "bun:test";
import type { EngineEvent } from "../../agent/engine.ts";
import type { ConversationMessage } from "../../types/core.ts";
import {
	appendTail,
	applyEngineEvent,
	coalescePendingEngineEvent,
	DISPLAY_STREAM_CHARS,
	persistedToDisplay,
	toolDiff,
} from "./reducer.ts";
import type { DisplayMessage } from "./types.ts";

function fold(events: EngineEvent[]): DisplayMessage[] {
	return events.reduce<DisplayMessage[]>(
		(acc, ev) => applyEngineEvent(acc, ev),
		[],
	);
}

/** Mirrors App.tsx windowDisplayMessages' canStillChange for the live split. */
function liveSplit(messages: DisplayMessage[]) {
	const last = messages[messages.length - 1];
	const streaming =
		last?.kind === "assistant" ? last.live === true : last?.kind === "thinking";
	return {
		committed: streaming ? messages.slice(0, -1) : messages,
		live: streaming ? (last ?? null) : null,
	};
}

describe("applyEngineEvent turn consolidation", () => {
	it("accumulates text chunks into one live assistant turn", () => {
		const msgs = fold([
			{ type: "text", content: "Hel" },
			{ type: "text", content: "lo" },
		]);
		expect(msgs).toHaveLength(1);
		const m = msgs[0];
		expect(m.kind).toBe("assistant");
		if (m.kind === "assistant") {
			expect(m.text).toBe("Hello");
			expect(m.live).toBe(true);
		}
	});

	it("keeps a sentence whole when a tool call lands mid-sentence", () => {
		const msgs = fold([
			{ type: "text", content: '"Harness" tanımıyorum, önce ' },
			{
				type: "tool_call",
				toolCall: { id: "t1", name: "Read", input: { file_path: "/a" } },
			},
			{ type: "text", content: "ne olduğunu netleştireyim." },
		]);
		expect(msgs).toHaveLength(2);
		const [tool, assistant] = msgs;
		expect(tool.kind).toBe("tool");
		if (tool.kind === "tool") {
			expect(tool.name).toBe("Read");
			expect(tool.status).toBe("running");
		}
		expect(assistant.kind).toBe("assistant");
		if (assistant.kind === "assistant") {
			expect(assistant.text).toBe(
				'"Harness" tanımıyorum, önce ne olduğunu netleştireyim.',
			);
			expect(assistant.live).toBe(true);
		}
	});

	it("keeps chronological blocks when the pre-tool sentence is complete", () => {
		const msgs = fold([
			{ type: "text", content: "Önce depoyu inceleyeceğim." },
			{
				type: "tool_call",
				toolCall: { id: "t1", name: "Read", input: { file_path: "/a" } },
			},
			{ type: "text", content: "Sonuç burada." },
		]);
		expect(msgs.map((m) => m.kind)).toEqual(["assistant", "tool", "assistant"]);
		if (msgs[0]?.kind === "assistant") expect(msgs[0].live).toBe(false);
	});

	it("closes the turn on done", () => {
		const msgs = fold([{ type: "text", content: "Answer" }, { type: "done" }]);
		const m = msgs[0];
		expect(m.kind).toBe("assistant");
		if (m.kind === "assistant") {
			expect(m.live).toBe(false);
		}
	});

	it("surfaces a plain system card for a done completionMessage", () => {
		const msgs = fold([
			{ type: "text", content: "Answer" },
			{ type: "done", completionMessage: "Learned skill: verified-workflow-x" },
		]);
		expect(msgs).toHaveLength(2);
		const sys = msgs[1];
		expect(sys.kind).toBe("system");
		if (sys.kind === "system") {
			expect(sys.text).toBe("Learned skill: verified-workflow-x");
			expect(sys.text).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
		}
	});

	it("renders an activity event as its own narration row, not body text", () => {
		const msgs = fold([
			{ type: "activity", activity: { phase: "implementing", message: "Şimdi handler'ı düzenliyorum", importance: "major" } },
			{ type: "text", content: "Yaptım." },
		]);
		expect(msgs).toHaveLength(2);
		const [activity, assistant] = msgs;
		expect(activity.kind).toBe("activity");
		if (activity.kind === "activity") {
			expect(activity.text).toBe("Şimdi handler'ı düzenliyorum");
			expect(activity.phase).toBe("implementing");
			expect(activity.importance).toBe("major");
		}
		expect(assistant.kind).toBe("assistant");
		if (assistant.kind === "assistant") {
			expect(assistant.text).toBe("Yaptım.");
			expect(assistant.text).not.toContain("düzenliyorum");
		}
	});

	it("drops an empty activity payload without producing a row", () => {
		const msgs = fold([
			{ type: "activity", activity: { message: "" } },
			{ type: "text", content: "ok" },
		]);
		expect(msgs).toHaveLength(1);
		expect(msgs[0]?.kind).toBe("assistant");
	});

	it("updates a standalone tool row by id", () => {
		const msgs = fold([
			{
				type: "tool_call",
				toolCall: { id: "t1", name: "Bash", input: { command: "ls" } },
			},
			{
				type: "tool_result",
				toolResult: {
					toolCallId: "t1",
					content: "a.txt\nb.txt",
					isError: false,
				},
			},
		]);
		expect(msgs).toHaveLength(1);
		const m = msgs[0];
		expect(m.kind).toBe("tool");
		if (m.kind === "tool") {
			expect(m.status).toBe("ok");
			expect(m.result).toContain("a.txt");
		}
	});
});

describe("persistedToDisplay consolidation", () => {
	it("preserves persisted user and assistant timestamps on resume", () => {
		const userTime = "2026-07-04T12:23:00.000Z";
		const assistantTime = "2026-07-04T12:24:30.000Z";
		const out = persistedToDisplay([
			{ type: "user", content: "hello", timestamp: userTime },
			{ type: "assistant", content: "world", timestamp: assistantTime },
		]);
		expect(out[0]?.kind).toBe("user");
		if (out[0]?.kind === "user") {
			expect(out[0].createdAt).toBe(Date.parse(userTime));
		}
		expect(out[1]?.kind).toBe("assistant");
		if (out[1]?.kind === "assistant") {
			expect(out[1].createdAt).toBe(Date.parse(assistantTime));
		}
	});

	it("reconstructs a mid-sentence tool without splitting the sentence", () => {
		const persisted: ConversationMessage[] = [
			{
				type: "assistant",
				content: "Checking the file",
				thinking: "Need to read /a",
				toolCalls: [{ id: "t1", name: "Read", input: { file_path: "/a" } }],
			},
			{
				type: "tool_result",
				toolCallId: "t1",
				toolName: "Read",
				content: "data",
			},
			{ type: "assistant", content: " and here is the answer." },
		];
		const out = persistedToDisplay(persisted);
		expect(out).toHaveLength(2);
		const [tool, assistant] = out;
		expect(tool.kind).toBe("tool");
		if (tool.kind === "tool") {
			expect(tool.status).toBe("ok");
			expect(tool.result).toContain("data");
		}
		expect(assistant.kind).toBe("assistant");
		if (assistant.kind === "assistant") {
			expect(assistant.text).toContain(
				"Checking the file and here is the answer.",
			);
			expect(assistant.thinking).toContain("Need to read");
		}
	});

	it("re-renders narration segments as activity rows without duplication", () => {
		const narration = "Şimdi dosyayı okuyorum.";
		const persisted: ConversationMessage[] = [
			{
				type: "assistant",
				content: `${narration}\nİşte sonuç.`,
				activity: {
					segments: [
						{ start: 0, end: narration.length, phase: "investigating", importance: "major" },
					],
				},
			},
			{ type: "assistant", content: "Tüm cevap burada." },
		];
		const out = persistedToDisplay(persisted);
		// activity row + two answer rows (consolidation may merge across rows).
		const kinds = out.map((m) => m.kind);
		expect(kinds).toContain("activity");
		const activity = out.find((m) => m.kind === "activity");
		expect(activity?.kind).toBe("activity");
		if (activity?.kind === "activity") {
			expect(activity.text).toBe(narration);
			expect(activity.phase).toBe("investigating");
			expect(activity.importance).toBe("major");
		}
		// Answer text keeps the remaining spans and the narration is never
		// duplicated in the assistant body.
		const assistantTexts = out
			.filter((m): m is Extract<DisplayMessage, { kind: "assistant" }> => m.kind === "assistant")
			.map((m) => m.text);
		expect(assistantTexts.join("\n")).toContain("İşte sonuç.");
		expect(assistantTexts.join("\n")).toContain("Tüm cevap burada.");
		expect(assistantTexts.join("\n")).not.toContain(narration);
	});

	it("preserves the narration→answer ordering for interleaved segments", () => {
		const segA = "Önce incele.";
		const segB = "Şimdi uygula.";
		const persisted: ConversationMessage[] = [
			{
				type: "assistant",
				content: `${segA}\nara\n${segB}\nuygula`,
				activity: {
					segments: [
						{ start: 0, end: segA.length, phase: "investigating", importance: "major" },
						{
							start: segA.length + 5,
							end: segA.length + 5 + segB.length,
							phase: "implementing",
							importance: "quiet",
						},
					],
				},
			},
		];
		const out = persistedToDisplay(persisted);
		const activityRows = out.filter(
			(m): m is Extract<DisplayMessage, { kind: "activity" }> => m.kind === "activity",
		);
		expect(activityRows.map((m) => m.text)).toEqual([segA, segB]);
		expect(activityRows[1]?.phase).toBe("implementing");
		expect(activityRows[1]?.importance).toBe("quiet");
		const answer = out
			.filter((m): m is Extract<DisplayMessage, { kind: "assistant" }> => m.kind === "assistant")
			.map((m) => m.text)
			.join("\n");
		expect(answer).toContain("ara");
		expect(answer).toContain("uygula");
		expect(answer).not.toContain(segA);
		expect(answer).not.toContain(segB);
	});

	it("treats content without segments as plain answer text (backward compat)", () => {
		const out = persistedToDisplay([
			{ type: "assistant", content: "Plain answer, no narration." },
		]);
		expect(out).toHaveLength(1);
		expect(out[0]?.kind).toBe("assistant");
		if (out[0]?.kind === "assistant") {
			expect(out[0].text).toBe("Plain answer, no narration.");
		}
	});
	it("replays first-class narration text without depending on assistant body ranges", () => {
		const narration = "Dosyayı inceliyorum.";
		const out = persistedToDisplay([
			{
				type: "assistant",
				content: "Dosyayı inceliyorum. Sonuç burada.",
				activity: {
					segments: [
						{ text: narration, phase: "investigating", importance: "quiet" },
					],
				},
			},
		]);
		const activity = out.find((m) => m.kind === "activity");
		expect(activity?.kind).toBe("activity");
		if (activity?.kind === "activity") expect(activity.text).toBe(narration);
		const body = out
			.filter((m): m is Extract<DisplayMessage, { kind: "assistant" }> => m.kind === "assistant")
			.map((m) => m.text)
			.join("\n");
		expect(body).toContain("Sonuç burada.");
		expect(body).not.toContain(narration);
	});

	it("replays legacy offset-only segments (records written before first-class text)", () => {
		const content = "Dosyayı inceliyorum. Sonuç burada.";
		const out = persistedToDisplay([
			{
				type: "assistant",
				content,
				activity: {
					segments: [{ start: 0, end: 20, phase: "investigating" }],
				},
			},
		]);
		const activity = out.find((m) => m.kind === "activity");
		expect(activity?.kind).toBe("activity");
		if (activity?.kind === "activity") {
			expect(activity.text).toContain("inceliyorum");
		}
		const body = out
			.filter((m): m is Extract<DisplayMessage, { kind: "assistant" }> => m.kind === "assistant")
			.map((m) => m.text)
			.join("\n");
		expect(body).toContain("Sonuç burada.");
	});

	it("falls back to legacy offsets when first-class text is absent from the body", () => {
		// Body was redacted/rewritten after the segment text was captured, so the
		// first-class text no longer appears verbatim; offsets still locate a span.
		const out = persistedToDisplay([
			{
				type: "assistant",
				content: "Redacted narration span. Final answer.",
				activity: {
					segments: [
						{ text: "TEXT NOT IN BODY", start: 0, end: 23, phase: "investigating" },
					],
				},
			},
		]);
		const activity = out.find((m) => m.kind === "activity");
		expect(activity?.kind).toBe("activity");
		if (activity?.kind === "activity") {
			expect(activity.text).toContain("Redacted narration span");
		}
		const body = out
			.filter((m): m is Extract<DisplayMessage, { kind: "assistant" }> => m.kind === "assistant")
			.map((m) => m.text)
			.join("\n");
		expect(body).toContain("Final answer.");
	});

	it("preserves narration -> tool -> narration ordering across a resumed turn", () => {
		const out = persistedToDisplay([
			{
				type: "assistant",
				content: "Önce okuyorum.",
				activity: { segments: [{ text: "Önce okuyorum.", phase: "investigating" }] },
				toolCalls: [{ id: "t1", name: "Read", input: { file_path: "/a" } }],
			},
			{ type: "tool_result", toolCallId: "t1", toolName: "Read", content: "data" },
			{
				type: "assistant",
				content: "Bitti.",
				activity: { segments: [{ text: "Bitti.", phase: "finalizing" }] },
			},
		]);
		const kinds = out.map((m) => m.kind);
		const firstActivity = kinds.indexOf("activity");
		const tool = kinds.indexOf("tool");
		const lastActivity = kinds.lastIndexOf("activity");
		expect(firstActivity).toBeGreaterThanOrEqual(0);
		expect(tool).toBeGreaterThan(firstActivity);
		expect(lastActivity).toBeGreaterThan(tool);
	});
});

// windowDisplayMessages is in App.tsx; here we assert the same committed/live
// split contract via a mirror of canStillChange: a live turn stays the single
// mutable cell.
describe("live/committed split", () => {
	it("a mid-sentence tool stays committed while the assistant remains live", () => {
		const msgs = fold([
			{ type: "text", content: "Working" },
			{ type: "tool_call", toolCall: { id: "t1", name: "Grep", input: {} } },
		]);
		const { committed, live } = liveSplit(msgs);
		expect(committed).toHaveLength(1);
		expect(committed[0]?.kind).toBe("tool");
		expect(live?.kind).toBe("assistant");
	});

	it("after done the turn is committed", () => {
		const msgs = fold([{ type: "text", content: "Done" }, { type: "done" }]);
		const { committed, live } = liveSplit(msgs);
		expect(committed).toHaveLength(1);
		expect(live).toBeNull();
	});
});

describe("coalescePendingEngineEvent O(N^2) guard", () => {
	it("caps the accumulated content when many deltas merge", () => {
		const queue: EngineEvent[] = [];
		const chunk = 200;
		const count = Math.ceil((DISPLAY_STREAM_CHARS + 10_000) / chunk);
		for (let i = 0; i < count; i++) {
			coalescePendingEngineEvent(queue, { type: "text", content: "x".repeat(chunk) });
		}
		expect(queue).toHaveLength(1);
		const content = queue[0].content ?? "";
		expect(content.length).toBeLessThanOrEqual(DISPLAY_STREAM_CHARS);
	});

	it("keeps the tail, not the head, when truncating", () => {
		const queue: EngineEvent[] = [];
		const halfPlus = Math.floor(DISPLAY_STREAM_CHARS * 0.75);
		coalescePendingEngineEvent(queue, { type: "text", content: "A".repeat(halfPlus) });
		coalescePendingEngineEvent(queue, { type: "text", content: "B".repeat(halfPlus) });
		expect(queue).toHaveLength(1);
		const content = queue[0].content ?? "";
		expect(content.length).toBeLessThanOrEqual(DISPLAY_STREAM_CHARS);
		expect(content.endsWith("B".repeat(halfPlus))).toBe(true);
		expect(content.length).toBe(DISPLAY_STREAM_CHARS);
	});

	it("appendTail never exceeds the display budget", () => {
		const halfPlus = Math.floor(DISPLAY_STREAM_CHARS * 0.75);
		const a = "a".repeat(halfPlus);
		const b = "b".repeat(halfPlus);
		const merged = appendTail(a, b);
		expect(merged.length).toBeLessThanOrEqual(DISPLAY_STREAM_CHARS);
		expect(merged.endsWith(b)).toBe(true);
	});
});

describe("applyEngineEvent live tool output (tool_output)", () => {
	it("streams partial output into the running tool card", () => {
		const msgs = fold([
			{
				type: "tool_call",
				toolCall: { id: "bash-1", name: "Bash", input: { command: "make" } },
			},
			{ type: "tool_output", toolOutput: { toolCallId: "bash-1", chunk: "cc -O2 main.c\n" } },
			{ type: "tool_output", toolOutput: { toolCallId: "bash-1", chunk: "linking..." } },
		]);
		const card = msgs.find((m) => m.kind === "tool")!;
		expect(card.kind).toBe("tool");
		if (card.kind === "tool") {
			expect(card.status).toBe("running");
			expect(card.partialResult).toBe("cc -O2 main.c\nlinking...");
		}
	});

	it("caps the streaming buffer to the tail and ignores finished/unknown cards", () => {
		const big = "x".repeat(9000);
		const msgs = fold([
			{
				type: "tool_call",
				toolCall: { id: "t1", name: "Bash", input: { command: "cat big" } },
			},
			{ type: "tool_output", toolOutput: { toolCallId: "t1", chunk: big } },
			{ type: "tool_output", toolOutput: { toolCallId: "t1", chunk: "y" } },
			{ type: "tool_output", toolOutput: { toolCallId: "t1", chunk: "tail" } },
		]);
		const card = msgs.find((m) => m.kind === "tool")!;
		if (card.kind === "tool") {
			// 9001 + 4 > cap → tail kept; the LAST chunk survives.
			expect(card.partialResult).toContain("tail");
			expect(card.partialResult!.length).toBeLessThanOrEqual(8_004);
		}
	});

	it("tool_result replaces the streamed partial with the sealed result", () => {
		const msgs = fold([
			{
				type: "tool_call",
				toolCall: { id: "t1", name: "Bash", input: { command: "make" } },
			},
			{ type: "tool_output", toolOutput: { toolCallId: "t1", chunk: "compiling..." } },
			{
				type: "tool_result",
				toolResult: { toolCallId: "t1", content: "Build OK", isError: false },
			},
			{ type: "tool_output", toolOutput: { toolCallId: "t1", chunk: "late" } },
		]);
		const card = msgs.find((m) => m.kind === "tool")!;
		if (card.kind === "tool") {
			expect(card.status).toBe("ok");
			expect(card.result).toBe("Build OK");
			// Late chunks are dropped once the card sealed.
			expect(card.partialResult).toBe("compiling...");
		}
	});
});

describe("toolDiff (real LCS diff engine)", () => {
	it("Edit produces -old / +new for a single changed line", () => {
		const d = toolDiff("Edit", {
			old_string: "a\nb\nc",
			new_string: "a\nB\nc",
		});
		expect(d).toBe("-b\n+B");
	});

	it("Edit with a pure insertion yields only + lines", () => {
		const d = toolDiff("Edit", {
			old_string: "a\nc",
			new_string: "a\nb\nc",
		});
		expect(d).toBe("+b");
	});

	it("Edit with a pure deletion yields only - lines", () => {
		const d = toolDiff("Edit", {
			old_string: "a\nb\nc",
			new_string: "a\nc",
		});
		expect(d).toBe("-b");
	});

	it("Edit with no change returns undefined (no diff card)", () => {
		const d = toolDiff("Edit", {
			old_string: "a\nb",
			new_string: "a\nb",
		});
		expect(d).toBeUndefined();
	});

	it("Write shows the whole content as additions", () => {
		const d = toolDiff("Write", { content: "x\ny" });
		expect(d).toBe("+x\n+y");
	});

	it("MultiEdit concatenates each edit's LCS diff", () => {
		const d = toolDiff("MultiEdit", {
			edits: [
				{ old_string: "a\nb", new_string: "a\nB" },
				{ old_string: "c", new_string: "C" },
			],
		});
		expect(d).toBe("-b\n+B\n-c\n+C");
	});

	it("non-edit tools return undefined", () => {
		expect(toolDiff("Bash", { command: "ls" })).toBeUndefined();
		expect(toolDiff("Read", { file_path: "/x" })).toBeUndefined();
	});
});

describe("10WH persistedToDisplay linear construction parity and edge cases", () => {
	it("handles 1,000 turns / 3,000 messages with duplicate tool ids, orphan results, and mid-sentence tool resumes", () => {
		const msgs = [];
		for (let i = 0; i < 1000; i++) {
			msgs.push({
				type: "user" as const,
				content: `q-${i}`,
				timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
			});
			msgs.push({
				type: "assistant" as const,
				content: i % 3 === 0 ? `Checking ${i}` : `Done ${i}.`,
				thinking: i % 4 === 0 ? `thought ${i}` : undefined,
				toolCalls: [{ id: `tc-${i}`, name: "Read", input: { file_path: `src/f-${i}.ts` } }],
				timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
			});
			msgs.push({
				type: "tool_result" as const,
				toolCallId: `tc-${i}`,
				toolName: "Read",
				content: `res-${i}`,
				isError: i % 10 === 0,
				timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
			});
		}
		const t0 = performance.now();
		const out = persistedToDisplay(msgs);
		const elapsed = performance.now() - t0;
		expect(out).toHaveLength(3000);
		expect(elapsed).toBeLessThan(100);
		expect(out.every((m) => m.kind !== "assistant" || m.live === false)).toBe(true);
		// Turn 0 has mid-sentence "Checking 0", so tool tc-0 moves before the assistant row.
		const firstResult = out[1];
		expect(firstResult).toMatchObject({
			kind: "tool",
			id: "tc-0",
			status: "error",
			result: "res-0",
		});

		// Orphan tool_result + duplicate tool_call update
		const edge = persistedToDisplay([
			{ type: "user", content: "hi" },
			{
				type: "assistant",
				content: "mid-sentence",
				toolCalls: [
					{ id: "dup", name: "Read", input: { file_path: "a.ts" } },
					{ id: "dup", name: "Read", input: { file_path: "b.ts" } },
				],
			},
			{ type: "tool_result", toolCallId: "dup", toolName: "Read", content: "ok", isError: false },
			{ type: "tool_result", toolCallId: "orphan", toolName: "Bash", content: "orphan out", isError: true },
		]);
		expect(edge.map((m) => m.kind)).toEqual(["user", "tool", "assistant", "tool"]);
		expect(edge[1]).toMatchObject({ kind: "tool", id: "dup", preview: "b.ts", status: "ok", result: "ok" });
		expect(edge[2]).toMatchObject({ kind: "assistant", text: "mid-sentence", live: false });
		expect(edge[3]).toMatchObject({ kind: "tool", id: "orphan", status: "error", result: "orphan out" });
	});
});
