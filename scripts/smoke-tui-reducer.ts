#!/usr/bin/env bun
// Smoke test for src/tui2/shared/reducer.ts: the PURE fold of engine events into the TUI
// display model (no React, no I/O). 0 coverage before this. Pins: toolPreview's
// per-tool salient-arg extraction, toolDiff's common-prefix/suffix-trimmed +/- diff
// for the edit family, applyEngineEvent's streaming accumulation (append-to-trailing,
// tool_call/tool_result by id, immutability), and persistedToDisplay's transcript
// reconstruction (thinking surfaced, tool-only turns dropped, tool inputs remembered).

import type { EngineEvent } from "../src/agent/engine.ts";
import {
	applyEngineEvent,
	coalescePendingEngineEvent,
	countLines,
	DISPLAY_RESULT_CHARS,
	DISPLAY_STREAM_CHARS,
	forDisplayResult,
	forDisplayStreamText,
	persistedToDisplay,
	STREAM_RENDER_INTERVAL_MS,
	shouldFlushFirstStreamFrame,
	toolDiff,
	toolPreview,
} from "../src/tui2/shared/reducer.ts";
import type { DisplayMessage } from "../src/tui2/shared/types.ts";
import type { ConversationMessage } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function hasLoneSurrogate(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(i + 1);
			if (next < 0xdc00 || next > 0xdfff) return true;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) return true;
	}
	return false;
}

function main(): void {
	check(
		"stream rendering follows the 20fps Ink frame budget",
		STREAM_RENDER_INTERVAL_MS === 50,
	);
	check(
		"first visible text chunk bypasses the one-second stream cadence",
		shouldFlushFirstStreamFrame(false, { type: "text", content: "hello" }),
	);
	check(
		"later text chunks stay on the bounded cadence",
		!shouldFlushFirstStreamFrame(true, { type: "text", content: "world" }),
	);
	check(
		"empty and metadata events do not create a blank first frame",
		!shouldFlushFirstStreamFrame(false, { type: "text", content: "" }) &&
			!shouldFlushFirstStreamFrame(false, { type: "usage" }),
	);
	{
		let messages: DisplayMessage[] = [];
		for (let i = 0; i < 200; i++) {
			messages = applyEngineEvent(messages, {
				type: "text",
				content: "x".repeat(1000),
			});
		}
		const text = messages[0]?.kind === "assistant" ? messages[0].text : "";
		check(
			"live assistant display text stays byte-bounded",
			text.length <= DISPLAY_STREAM_CHARS && text.endsWith("x".repeat(1000)),
		);
	}
	{
		const body = `\`\`\`ts\n${"x".repeat(DISPLAY_STREAM_CHARS + 100)}\n\`\`\`\nafter`;
		const text = forDisplayStreamText(body);
		check(
			"stream tail preserves fenced markdown context",
			(text.match(/^\s*\`\`\`/gm)?.length ?? 0) === 2 && text.endsWith("after"),
		);
		const surrogateTail = forDisplayStreamText(
			`😀${"x".repeat(DISPLAY_STREAM_CHARS)}`,
		);
		check(
			"stream tail never contains a lone surrogate",
			!hasLoneSurrogate(surrogateTail),
		);
	}
	// ── toolPreview: the salient argument per tool ───────────────────────────────
	check(
		"Read preview is the file_path",
		toolPreview("Read", { file_path: "/a/b.ts" }) === "/a/b.ts",
	);
	check(
		"Edit/Write/MultiEdit also use file_path",
		toolPreview("Write", { file_path: "/x" }) === "/x" &&
			toolPreview("MultiEdit", { file_path: "/y" }) === "/y",
	);
	check(
		"NotebookEdit uses notebook_path",
		toolPreview("NotebookEdit", { notebook_path: "/n.ipynb" }) === "/n.ipynb",
	);
	check(
		"Bash preview is the command",
		toolPreview("Bash", { command: "ls -la" }) === "ls -la",
	);
	check(
		"Grep/Glob preview is the pattern",
		toolPreview("Grep", { pattern: "foo" }) === "foo" &&
			toolPreview("Glob", { pattern: "*.ts" }) === "*.ts",
	);
	check(
		"LS preview is the path",
		toolPreview("LS", { path: "/dir" }) === "/dir",
	);
	check(
		"WebFetch/WebSearch use url/query",
		toolPreview("WebFetch", { url: "http://x" }) === "http://x" &&
			toolPreview("WebSearch", { query: "q" }) === "q",
	);
	check(
		"TaskCreate preview is the subject",
		toolPreview("TaskCreate", { subject: "do it" }) === "do it",
	);
	check(
		"TaskUpdate shows id → status",
		toolPreview("TaskUpdate", { taskId: "t1", status: "done" }) === "t1 → done",
	);
	check(
		"TaskUpdate with no status shows just the id",
		toolPreview("TaskUpdate", { taskId: "t1" }) === "t1",
	);
	check(
		"Agent prefers description, falls back to prompt",
		toolPreview("Agent", { description: "d" }) === "d" &&
			toolPreview("Agent", { prompt: "p" }) === "p",
	);
	check(
		"Zeus reports the worker count",
		toolPreview("Zeus", { tasks: [1, 2, 3] }) === "3 worker(s)",
	);
	check(
		"an unknown tool falls back to human-readable key/value instead of raw JSON",
		toolPreview("Mystery", { a: 1 }) === "a: 1" &&
			toolPreview("UpdateWorkState", { summary: "Objective: clean" }) === "Objective: clean",
	);
	check(
		"a missing salient field yields empty string",
		toolPreview("Read", {}) === "",
	);
	check(
		"a non-string field yields empty string",
		toolPreview("Bash", { command: 42 }) === "",
	);

	// ── toolDiff: trimmed +/- diff for the edit family, undefined otherwise ──────
	check(
		"Edit diff shows only the changed middle line",
		toolDiff("Edit", { old_string: "a\nb\nc", new_string: "a\nX\nc" }) ===
			"-b\n+X",
	);
	check(
		"Edit with identical strings yields no diff",
		toolDiff("Edit", { old_string: "same", new_string: "same" }) === undefined,
	);
	check(
		"a pure-addition Edit shows only + lines",
		toolDiff("Edit", { old_string: "", new_string: "new line" }) ===
			"+new line",
	);
	check(
		"a pure-deletion Edit shows only - lines",
		toolDiff("Edit", { old_string: "gone", new_string: "" }) === "-gone",
	);
	check(
		"Write diff is all content as additions",
		toolDiff("Write", { content: "l1\nl2" }) === "+l1\n+l2",
	);
	check(
		"Write of empty content yields no diff",
		toolDiff("Write", { content: "" }) === undefined,
	);
	check(
		"MultiEdit concatenates per-edit diffs",
		toolDiff("MultiEdit", {
			edits: [
				{ old_string: "a", new_string: "b" },
				{ old_string: "c", new_string: "d" },
			],
		}) === "-a\n+b\n-c\n+d",
	);
	check(
		"a non-edit tool has no diff",
		toolDiff("Bash", { command: "x" }) === undefined,
	);
	check(
		"Read has no diff",
		toolDiff("Read", { file_path: "/a" }) === undefined,
	);

	// ── bounded stream queue: adjacent deltas coalesce instead of retaining one
	// EngineEvent object per provider chunk while the renderer is behind.
	{
		const queue: EngineEvent[] = [];
		const owned: EngineEvent = { type: "text", content: "a" };
		coalescePendingEngineEvent(queue, owned);
		coalescePendingEngineEvent(queue, { type: "text", content: "b" });
		check(
			"coalescing never mutates caller-owned events",
			owned.content === "a" && queue[0]?.content === "ab" && queue[0] !== owned,
		);
		queue.length = 0;
		for (let i = 0; i < 10_000; i++) {
			coalescePendingEngineEvent(queue, { type: "text", content: "x" });
		}
		check(
			"10k adjacent text deltas coalesce into one pending event",
			queue.length === 1 && queue[0]?.content?.length === 10_000,
		);
		coalescePendingEngineEvent(queue, {
			type: "tool_call",
			toolCall: { id: "b1", name: "Read", input: { file_path: "/x" } },
		});
		coalescePendingEngineEvent(queue, { type: "text", content: "after" });
		check(
			"boundary events preserve ordering and prevent cross-boundary coalescing",
			queue.length === 3 &&
				queue[1]?.type === "tool_call" &&
				queue[2]?.content === "after",
		);
	}

	// ── applyEngineEvent: streaming text/thinking accumulation ───────────────────
	{
		const m0: DisplayMessage[] = [];
		const m1 = applyEngineEvent(m0, {
			type: "text",
			content: "Hel",
		} as EngineEvent);
		check(
			"first text chunk creates an assistant message",
			m1.length === 1 &&
				m1[0].kind === "assistant" &&
				(m1[0] as { text: string }).text === "Hel",
		);
		const m2 = applyEngineEvent(m1, {
			type: "text",
			content: "lo",
		} as EngineEvent);
		check(
			"a following text chunk appends to the trailing assistant",
			m2.length === 1 && (m2[0] as { text: string }).text === "Hello",
		);
		check(
			"applyEngineEvent did not mutate the input array",
			m1.length === 1 && (m1[0] as { text: string }).text === "Hel",
		);

		const same = applyEngineEvent(m2, {
			type: "text",
			content: "",
		} as EngineEvent);
		check("an empty text chunk leaves messages unchanged", same === m2);
	}

	// ── thinking, and a text-after-thinking boundary ─────────────────────────────
	{
		let m: DisplayMessage[] = [];
		m = applyEngineEvent(m, {
			type: "thinking",
			content: "hmm",
		} as EngineEvent);
		m = applyEngineEvent(m, {
			type: "thinking",
			content: "...",
		} as EngineEvent);
		// Consolidation: thinking lands ON the single assistant turn (no standalone
		// `kind:"thinking"` row), and following text joins the SAME turn.
		check(
			"thinking chunks accumulate into one thinking block",
			m.length === 1 &&
				m[0].kind === "assistant" &&
				(m[0] as { thinking?: string }).thinking === "hmm...",
		);
		m = applyEngineEvent(m, { type: "text", content: "answer" } as EngineEvent);
		check(
			"text after thinking joins the same assistant turn",
			m.length === 1 &&
				m[0].kind === "assistant" &&
				(m[0] as { text: string }).text === "answer" &&
				(m[0] as { thinking?: string }).thinking === "hmm...",
		);
		// Empty-thinking no-op: the symmetric sibling of the empty-text no-op above
		// (a separate guard on line 133). A delta with no content must return the SAME
		// array, never push an empty thinking block.
		const noopThink = applyEngineEvent(m, {
			type: "thinking",
			content: "",
		} as EngineEvent);
		check(
			"an empty thinking chunk leaves messages unchanged (same ref)",
			noopThink === m,
		);
	}

	// ── interleave: assistant text resuming AFTER a tool card ─────────────────────
	{
		// A bare tool card with NO preceding assistant: nothing to merge into, so the
		// continuation text starts a fresh assistant and leaves the card intact.
		const afterTool: DisplayMessage[] = [
			{
				kind: "tool",
				id: "c0",
				name: "Read",
				status: "ok",
				preview: "/x",
				result: "data",
			} as DisplayMessage,
		];
		const m = applyEngineEvent(afterTool, {
			type: "text",
			content: "resuming",
		} as EngineEvent);
		check(
			"text after a lone tool card starts a NEW assistant and leaves the card intact",
			m.length === 2 &&
				m[1].kind === "assistant" &&
				(m[1] as { text: string }).text === "resuming" &&
				m[0].kind === "tool" &&
				(m[0] as { result?: string }).result === "data",
		);
	}

	// ── sentence-aware tool boundary ──────────────────────────────────────────
	// An unfinished sentence remains one mutable assistant row after the tool;
	// a sentence that already ended stays above the tool and is sealed.
	{
		const run = (seq: EngineEvent[]): DisplayMessage[] => {
			let m: DisplayMessage[] = [];
			for (const ev of seq) m = applyEngineEvent(m, ev);
			return m;
		};
		const call = (id: string): EngineEvent =>
			({
				type: "tool_call",
				toolCall: { id, name: "Read", input: { file_path: "/x" } },
			}) as EngineEvent;
		const done = (id: string): EngineEvent =>
			({
				type: "tool_result",
				toolResult: { toolCallId: id, content: "data", isError: false },
			}) as EngineEvent;
		const txt = (content: string): EngineEvent =>
			({ type: "text", content }) as EngineEvent;
		const think = (content: string): EngineEvent =>
			({ type: "thinking", content }) as EngineEvent;
		const asstText = (m: DisplayMessage[]): string =>
			m
				.filter((x) => x.kind === "assistant")
				.map((x) => (x as { text: string }).text)
				.join("¦");

		// text → tool → text: unfinished text moves after the card and rejoins.
		const c1 = run([txt("Bakayım "), call("t1"), done("t1"), txt("config'e.")]);
		check(
			"text → tool → text keeps the unfinished sentence whole",
			asstText(c1) === "Bakayım config'e." &&
				c1.filter((x) => x.kind === "assistant").length === 1 &&
				c1[0]?.kind === "tool" &&
				(c1[0] as { status: string }).status === "ok",
		);

		// Thinking stays attached while the unfinished sentence moves below the tool.
		const c2 = run([
			txt("Bakayım "),
			think("planning"),
			call("t1"),
			done("t1"),
			txt("config'e."),
		]);
		check(
			"text → thinking → tool → text keeps one assistant block",
			asstText(c2) === "Bakayım config'e." &&
				c2.filter((x) => x.kind === "assistant").length === 1 &&
				!!(c2[1] as { thinking?: string }).thinking &&
				c2[0]?.kind === "tool",
		);

		// Thinking after the tool rejoins the same mutable assistant tail.
		const c3 = run([
			txt("Bakayım "),
			call("t1"),
			done("t1"),
			think("more"),
			txt("config'e."),
		]);
		check(
			"text → tool → thinking → text keeps thinking on the same sentence",
			asstText(c3) === "Bakayım config'e." &&
				c3.filter((x) => x.kind === "assistant").length === 1 &&
				c3[0]?.kind === "tool" &&
				!!(c3[1] as { thinking?: string }).thinking,
		);

		// text → thinking → text (NO tool): thinking must not split an unfinished
		// sentence, even when no tool ran.
		const c4 = run([txt("Bakayım "), think("planning"), txt("config'e.")]);
		check(
			"text → thinking → text (no tool) keeps the sentence whole",
			asstText(c4) === "Bakayım config'e." &&
				c4.filter((x) => x.kind === "assistant").length === 1,
		);

		// text(sentence END) → tool → text: the tool card seals the turn, so the
		// post-tool continuation opens a new assistant block below the card.
		const c5 = run([
			txt("Adding a retry guard."),
			call("t1"),
			done("t1"),
			txt("Now wiring it."),
		]);
		check(
			"text(sentence end) → tool → text opens a new assistant (card sealed)",
			c5.filter((x) => x.kind === "assistant").length === 2 &&
				asstText(c5) === "Adding a retry guard.¦Now wiring it." &&
				c5[1]?.kind === "tool",
		);

		// Repeated text→tool→text→tool: each tool seals the turn, so every
		// continuation opens a fresh assistant block below its card.
		const c6 = run([
			txt("First."),
			call("a"),
			done("a"),
			txt("Second."),
			call("b"),
			done("b"),
			txt("Third."),
		]);
		check(
			"repeated text+tool opens a fresh assistant per card (sealed)",
			c6.filter((x) => x.kind === "assistant").length === 3 &&
				asstText(c6) === "First.¦Second.¦Third." &&
				c6.filter((x) => x.kind === "tool").length === 2,
		);

		// ── Zeus/fleet card between text and its continuation (the reported bug) ──
		// A live fleetGroup (Zeus reviewer) card renders on top of a mid-sentence
		// assistant paragraph while the model keeps streaming. The continuation MUST
		// rejoin that paragraph, NOT start a new assistant below the card. This is
		// the exact "sentence continues in the paragraph below" case that survived
		// earlier fixes because they only skipped tool/thinking, not fleetGroup.
		const fleet: DisplayMessage = {
			kind: "fleetGroup",
			id: "z1",
			label: "zeus",
			workers: [],
		};
		const c7 = [...run([txt("Kritik kurallari ")]), fleet];
		const c7b = applyEngineEvent(c7, txt("siraliyorum."));
		check(
			"text → fleetGroup → text merges into ONE assistant (Zeus card does not split)",
			asstText(c7b) === "Kritik kurallari siraliyorum." &&
				c7b.filter((x) => x.kind === "assistant").length === 1 &&
				c7b.some((x) => x.kind === "fleetGroup"),
		);

		// ── system status line between text and its continuation ──────────────────
		const sys: DisplayMessage = { kind: "system", text: "auto mode" };
		const c8 = [...run([txt("Once prettier ")]), sys];
		const c8b = applyEngineEvent(c8, txt("fix ediyorum."));
		check(
			"text → system → text merges into ONE assistant (status line does not split)",
			asstText(c8b) === "Once prettier fix ediyorum." &&
				c8b.filter((x) => x.kind === "assistant").length === 1,
		);

		// ── mixed tool + fleetGroup pile between text and continuation ─────────────
		// The unfinished assistant remains reachable through the fleetGroup.
		const c9start = [
			...run([txt("Dropped section'lari "), call("z"), done("z")]),
			fleet,
		];
		const c9 = applyEngineEvent(c9start, txt("kritikligine gore siraliyorum."));
		check(
			"text → tool → fleetGroup → text keeps the unfinished sentence whole",
			asstText(c9) === "Dropped section'lari kritikligine gore siraliyorum." &&
				c9.filter((x) => x.kind === "assistant").length === 1 &&
				c9.some((x) => x.kind === "tool") &&
				c9.some((x) => x.kind === "fleetGroup"),
		);

		// Consolidation: a finished sentence before the Zeus card no longer starts a
		// second assistant; the continuation joins the same turn (the card stays as
		// its own row above/among the turn, it is not merged into the assistant).
		const c10start = [...run([txt("Cozdum.")]), fleet];
		const c10 = applyEngineEvent(c10start, txt("Simdi test ediyorum."));
		check(
			"text(sentence end) → fleetGroup → text joins ONE assistant turn",
			c10.filter((x) => x.kind === "assistant").length === 1 &&
				asstText(c10) === "Cozdum.Simdi test ediyorum." &&
				c10.some((x) => x.kind === "fleetGroup"),
		);
	}

	// ── tool_call then tool_result by id ─────────────────────────────────────────
	{
		let m: DisplayMessage[] = [];
		m = applyEngineEvent(m, {
			type: "tool_call",
			toolCall: { id: "tc1", name: "Bash", input: { command: "echo hi" } },
		} as EngineEvent);
		// Interleaved model: a tool_call opens its own `kind:"tool"` row.
		const card = m[0] as {
			kind: string;
			status?: string;
			preview?: string;
			result?: string;
			resultLineCount?: number;
		};
		check(
			"tool_call appends a running tool row",
			m.length === 1 && card.kind === "tool" && card.status === "running",
		);
		check("the tool row carries the input preview", card.preview === "echo hi");

		const ok = applyEngineEvent(m, {
			type: "tool_result",
			toolResult: { toolCallId: "tc1", content: "hi\n" },
		} as EngineEvent);
		const done = ok[0] as { status: string; result?: string; preview: string };
		check(
			"tool_result flips the matching row to ok and sets result",
			done.status === "ok" && done.result === "hi\n",
		);
		check(
			"tool_result preserves the original input preview",
			done.preview === "echo hi",
		);

		const err = applyEngineEvent(m, {
			type: "tool_result",
			toolResult: { toolCallId: "tc1", content: "boom", isError: true },
		} as EngineEvent);
		check(
			"an error tool_result flips the row to error",
			(err[0] as { status: string }).status === "error",
		);

		const noMatch = applyEngineEvent(m, {
			type: "tool_result",
			toolResult: { toolCallId: "nope", content: "x" },
		} as EngineEvent);
		check(
			"a tool_result with no matching id leaves the row running",
			(noMatch[0] as { status: string }).status === "running" &&
				noMatch.length === 1,
		);
		check("an unmatched tool_result is a no-op", noMatch === m);

		const duplicateCall = applyEngineEvent(m, {
			type: "tool_call",
			toolCall: { id: "tc1", name: "Bash", input: { command: "echo updated" } },
		} as EngineEvent);
		check(
			"a duplicate tool_call id updates instead of appending",
			duplicateCall.length === 1 &&
				(duplicateCall[0] as { preview: string }).preview === "echo updated",
		);

		const duplicateResult = applyEngineEvent(ok, {
			type: "tool_result",
			toolResult: { toolCallId: "tc1", content: "hi\n" },
		} as EngineEvent);
		check(
			"an identical duplicate tool_result is idempotent (same status/result)",
			(duplicateResult[0] as { status: string; result?: string }).status ===
				"ok" &&
				(duplicateResult[0] as { result?: string }).result === "hi\n" &&
				duplicateResult.length === 1,
		);

		// Display-cap: huge tool bodies must not land whole in React state (Zeus freeze).
		const fat = "line\n".repeat(DISPLAY_RESULT_CHARS); // well above the cap
		const fatCard = applyEngineEvent(m, {
			type: "tool_result",
			toolResult: { toolCallId: "tc1", content: fat, isError: false },
		} as EngineEvent);
		const fatDone = fatCard[0] as {
			result?: string;
			resultLineCount?: number;
		};
		check(
			"tool_result caps display result length",
			typeof fatDone.result === "string" &&
				fatDone.result.length < fat.length &&
				fatDone.result.includes("display truncated"),
		);
		check(
			"tool_result stores original line count (not capped count)",
			(fatDone.resultLineCount ?? 0) === countLines(fat),
		);
		const tiny = forDisplayResult("a\nb");
		check(
			"forDisplayResult leaves small payloads intact",
			tiny.result === "a\nb" && tiny.resultLineCount === 2,
		);
		check("countLines on empty is 0", countLines("") === 0);
	}

	// ── error + pass-through events ──────────────────────────────────────────────
	{
		const m = applyEngineEvent([], {
			type: "error",
			error: "kaboom",
		} as EngineEvent);
		check(
			"an error event appends a system message",
			m.length === 1 &&
				m[0].kind === "system" &&
				(m[0] as { text: string }).text === "error: kaboom",
		);
		// An error event with NO error string falls back to "unknown" (nullish ??);
		// the case above always supplied a message, so this pins the fallback branch.
		const noMsg = applyEngineEvent([], { type: "error" } as EngineEvent);
		check(
			"an error event with no message reads 'error: unknown'",
			noMsg.length === 1 &&
				(noMsg[0] as { text: string }).text === "error: unknown",
		);
		const base: DisplayMessage[] = [{ kind: "user", text: "q" }];
		check(
			"turn_done passes through unchanged",
			applyEngineEvent(base, { type: "turn_done" } as EngineEvent) === base,
		);
		// `done` is no longer a pass-through: it closes any live assistant turn
		// (live→committed). With no live turn the content is unchanged in shape.
		const afterDone = applyEngineEvent(base, { type: "done" } as EngineEvent);
		check(
			"done closes live turns and keeps content",
			afterDone.length === base.length &&
				afterDone[0].kind === "user" &&
				(afterDone[0] as { text: string }).text === "q",
		);
	}

	// ── persistedToDisplay: transcript reconstruction ────────────────────────────
	{
		const transcript: ConversationMessage[] = [
			{ type: "user", content: "hello" },
			{ type: "user", content: "" }, // empty user → dropped
			{
				type: "assistant",
				content: "",
				thinking: "reasoning",
				toolCalls: [{ id: "t1", name: "Read", input: { file_path: "/f.ts" } }],
			}, // tool-only turn
			{
				type: "tool_result",
				toolCallId: "t1",
				toolName: "Read",
				content: "file body",
			},
			{ type: "assistant", content: "final answer" },
			{ type: "system", content: "a note" },
		];
		const out = persistedToDisplay(transcript);
		check(
			"an empty user message is dropped",
			out.filter((m) => m.kind === "user").length === 1,
		);
		check(
			"the user message is reconstructed",
			out[0].kind === "user" && (out[0] as { text: string }).text === "hello",
		);
		// Prior-turn thinking stays on the single assistant row after the tool.
		const asst = out.find((m) => m.kind === "assistant") as
			| {
					text: string;
					thinking?: string;
					tools?: {
						name: string;
						preview: string;
						status: string;
						result?: string;
					}[];
			  }
			| undefined;
		check(
			"prior-turn thinking is surfaced on the assistant turn",
			asst?.thinking === "reasoning",
		);
		check(
			"tool + thinking + continuation reconstruct without a split sentence",
			out.filter((m) => m.kind === "assistant").length === 1 &&
				out.some((m) => m.kind === "tool"),
		);
		const toolRow = out.find((m) => m.kind === "tool") as
			| { name: string; preview: string; status: string; result?: string }
			| undefined;
		check(
			"the tool result is reconstructed with remembered input preview",
			toolRow?.name === "Read" &&
				toolRow?.preview === "/f.ts" &&
				toolRow?.result === "file body",
		);
		check(
			"the final assistant message is reconstructed",
			out.some(
				(m) =>
					m.kind === "assistant" &&
					(m as { text: string }).text === "final answer",
			),
		);
		check(
			"the system message is reconstructed",
			out.some(
				(m) => m.kind === "system" && (m as { text: string }).text === "a note",
			),
		);
	}

	// ── persistedToDisplay: orphan tool_result (no recorded toolCall input) ───────
	{
		// Resuming a TRUNCATED transcript can yield a tool_result whose toolCallId was
		// never seen in a preceding assistant.toolCalls (the call record was cut). The
		// preview map has no entry, so line 213 must fall back to "" rather than throw
		// or render undefined. The reconstruction test above always had the matching
		// input recorded; this pins the missing-input branch.
		const out = persistedToDisplay([
			{
				type: "tool_result",
				toolCallId: "orphan",
				toolName: "Bash",
				content: "out",
			},
		] as ConversationMessage[]);
		const tool = out.find((m) => m.kind === "tool") as
			{ preview: string; name: string; result?: string } | undefined;
		check(
			"an orphan tool_result reconstructs with an empty preview (no crash)",
			tool?.name === "Bash" && tool?.preview === "" && tool?.result === "out",
		);
	}

	// ── persistedToDisplay: the merge invariant survives a resume ────────────────
	// The agent loop persists text → tool → text as TWO assistant turns either side
	// of the tool_result (each turn is one model call). Reconstruction must rejoin
	// them into ONE assistant so a resumed transcript reads exactly like the live
	// stream did, honoring the same "a tool call never splits a sentence" rule.
	{
		const asstText = (m: DisplayMessage[]): string =>
			m
				.filter((x) => x.kind === "assistant")
				.map((x) => (x as { text: string }).text)
				.join("¦");
		const out = persistedToDisplay([
			{ type: "user", content: "soru" },
			{
				type: "assistant",
				content: "Bakayım ",
				toolCalls: [{ id: "t1", name: "Read", input: { file_path: "/x" } }],
			},
			{
				type: "tool_result",
				toolCallId: "t1",
				toolName: "Read",
				content: "data",
				isError: false,
			},
			{ type: "assistant", content: "config'e." },
		] as ConversationMessage[]);
		check(
			"resume keeps a mid-sentence tool interruption in one paragraph",
			asstText(out) === "Bakayım config'e." &&
				out.filter((x) => x.kind === "assistant").length === 1 &&
				out.some(
					(x) => x.kind === "tool" && (x as { status: string }).status === "ok",
				),
		);

		// A continuation turn that thinks before its text: the thinking is kept, and
		// the trailing text still rejoins the assistant across the tool + thinking.
		const out2 = persistedToDisplay([
			{
				type: "assistant",
				content: "Bakayım ",
				toolCalls: [{ id: "t1", name: "Read", input: { file_path: "/x" } }],
			},
			{
				type: "tool_result",
				toolCallId: "t1",
				toolName: "Read",
				content: "data",
				isError: false,
			},
			{ type: "assistant", content: "config'e.", thinking: "more" },
		] as ConversationMessage[]);
		check(
			"resume keeps thinking on the joined continuation",
			asstText(out2) === "Bakayım config'e." &&
				out2.filter((x) => x.kind === "assistant").length === 1 &&
				!!(
					out2.find(
						(x) =>
							x.kind === "assistant" &&
							(x as { text: string }).text.includes("config"),
					) as { thinking?: string }
				).thinking,
		);
	}

	// ── steered mid-turn message must NOT split a mid-sentence paragraph ─────────
	{
		const run = (seq: EngineEvent[]): DisplayMessage[] => {
			let m: DisplayMessage[] = [];
			for (const ev of seq) m = applyEngineEvent(m, ev);
			return m;
		};
		const txt = (c: string): EngineEvent =>
			({ type: "text", content: c }) as EngineEvent;
		const steer = (c: string): EngineEvent =>
			({ type: "steered", content: c }) as EngineEvent;
		const call = (id: string): EngineEvent =>
			({
				type: "tool_call",
				toolCall: { id, name: "Read", input: { file_path: "/x" } },
			}) as EngineEvent;
		const done = (id: string): EngineEvent =>
			({
				type: "tool_result",
				toolResult: { toolCallId: id, content: "data", isError: false },
			}) as EngineEvent;
		const asstText = (m: DisplayMessage[]): string =>
			m
				.filter((x) => x.kind === "assistant")
				.map((x) => (x as { text: string }).text)
				.join("¦");
		const asstCount = (m: DisplayMessage[]): number =>
			m.filter((x) => x.kind === "assistant").length;
		const hasSteered = (m: DisplayMessage[]): boolean =>
			m.some(
				(x) =>
					x.kind === "user" && (x as { steered?: boolean }).steered === true,
			);

		// The bug: a mid-turn message split the model's paragraph and left the first
		// half looking cut. Fix: the paragraph stays whole; the message renders after.
		const s1 = run([txt("Bu uzun bir "), steer("dur bekle"), txt("cümledir.")]);
		check(
			"steer mid-sentence: paragraph whole (one assistant, not split)",
			asstText(s1) === "Bu uzun bir cümledir." && asstCount(s1) === 1,
		);
		check(
			"steer mid-sentence: steered message marked + rendered last",
			hasSteered(s1) && s1[s1.length - 1].kind === "user",
		);

		// Consolidation: a finished sentence before the steer no longer starts a
		// second assistant; the continuation joins the same turn, steer renders after.
		const s2 = run([txt("Bitti."), steer("dur"), txt("Yeni cümle.")]);
		check(
			"steer after finished sentence: continuation joins ONE assistant",
			asstText(s2) === "Bitti.Yeni cümle." &&
				asstCount(s2) === 1 &&
				hasSteered(s2),
		);

		// Steer lands after a tool card: it stays its own row while the unfinished
		// assistant sentence remains the one mutable continuation.
		const s3 = run([
			txt("Bakayım "),
			call("t1"),
			done("t1"),
			steer("dur"),
			txt("config'e."),
		]);
		check(
			"steer after tool card keeps the assistant sentence whole",
			asstText(s3) === "Bakayım config'e." &&
				asstCount(s3) === 1 &&
				hasSteered(s3),
		);
	}

	console.error(`\nsmoke-tui-reducer: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
