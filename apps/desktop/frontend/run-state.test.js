import { expect, test } from "bun:test";
import {
	createRunState,
	recallAppend,
	reduceRunEvent,
} from "./run-state.js";

test("starts in an idle initial state", () => {
	const state = createRunState();

	expect(state.status).toBe("idle");
	expect(state.messages).toEqual([]);
	expect(state.ledger).toEqual([]);
	expect(state.sessionId).toBeNull();
	expect(state.error).toBeNull();
	expect(state.promptHistory).toEqual([]);
});

test("timeline maps the session chronology in order", () => {
	let state = createRunState();
	state = reduceRunEvent(state, {
		type: "submitted",
		prompt: "fix it",
		permissionMode: "acceptEdits",
	});
	state = reduceRunEvent(state, { type: "text", content: "Looking…" });
	state = reduceRunEvent(state, {
		type: "tool_call",
		id: "t1",
		name: "Edit",
		input: { file_path: "a.ts" },
	});
	state = reduceRunEvent(state, {
		type: "verification",
		verdict: "ok",
		evidence: "e",
	});

	expect(state.timeline.map((e) => e.kind)).toEqual([
		"user",
		"assistant",
		"tool",
		"verify",
	]);
	expect(state.timeline[0]).toMatchObject({
		kind: "user",
		text: "fix it",
		messageIndex: 0,
	});
	expect(state.timeline[1]).toMatchObject({
		kind: "assistant",
		text: "Looking…",
		messageIndex: 1,
	});
	expect(state.timeline[2]).toMatchObject({ kind: "tool", name: "Edit" });
	expect(state.timeline[3]).toMatchObject({ kind: "verify", verdict: "ok" });
});

test("streamed text folds into one assistant timeline entry", () => {
	let state = reduceRunEvent(createRunState(), { type: "text", content: "Hello " });
	state = reduceRunEvent(state, { type: "text", content: "world" });

	expect(state.timeline).toHaveLength(1);
	expect(state.timeline[0].kind).toBe("assistant");
	expect(state.timeline[0].text).toBe("Hello world");
	expect(state.timeline[0].messageIndex).toBe(0);
});

test("text after a tool call still folds into the open assistant entry", () => {
	let state = reduceRunEvent(createRunState(), { type: "text", content: "first" });
	state = reduceRunEvent(state, {
		type: "tool_call",
		id: "t1",
		name: "Bash",
		input: {},
	});
	state = reduceRunEvent(state, { type: "text", content: "second" });

	expect(state.timeline.map((e) => e.kind)).toEqual(["assistant", "tool"]);
	// Folds into the same entry, but on its own paragraph (no "firstsecond").
	expect(state.timeline[0].text).toBe("first\n\nsecond");
});

test("error and completed land in the timeline with message indexes", () => {
	let state = reduceRunEvent(createRunState(), {
		type: "submitted",
		prompt: "p",
		permissionMode: "default",
	});
	state = reduceRunEvent(state, { type: "error", error: "boom" });

	expect(state.timeline.map((e) => e.kind)).toEqual(["user", "error"]);
	expect(state.timeline[1].messageIndex).toBe(1);

	state = reduceRunEvent(createRunState(), {
		type: "completed",
		result: "done",
		isError: false,
		sessionId: "s1",
	});
	expect(state.timeline).toHaveLength(1);
	expect(state.timeline[0]).toMatchObject({
		kind: "assistant",
		text: "done",
		messageIndex: 0,
	});
});

test("submitted commits the prompt to the recall history", () => {
	let next = reduceRunEvent(createRunState(), {
		type: "submitted",
		prompt: "fix the tests",
		permissionMode: "acceptEdits",
	});
	next = reduceRunEvent(next, {
		type: "submitted",
		prompt: "run them again",
		permissionMode: "acceptEdits",
	});

	expect(next.promptHistory).toEqual(["fix the tests", "run them again"]);
});

test("recallAppend dedupes back-to-back prompts and caps the list", () => {
	expect(recallAppend([], "  hello  ")).toEqual(["hello"]);
	expect(recallAppend(["a", "b"], "b")).toEqual(["a", "b"]);
	expect(recallAppend(["a", "b"], "")).toEqual(["a", "b"]);
	expect(recallAppend(["a", "b"], "c")).toEqual(["a", "b", "c"]);

	const full = Array.from({ length: 50 }, (_, i) => `p${i}`);
	expect(recallAppend(full, "newest")).toHaveLength(50);
	expect(recallAppend(full, "newest")[49]).toBe("newest");
});

test("submitted commits the prompt and enters running", () => {
	const next = reduceRunEvent(createRunState(), {
		type: "submitted",
		prompt: "fix the tests",
		permissionMode: "acceptEdits",
	});

	expect(next.status).toBe("running");
	expect(next.messages).toEqual([{ role: "user", text: "fix the tests" }]);
});

test("text deltas append to the current assistant message", () => {
	const state = reduceRunEvent(createRunState(), {
		type: "submitted",
		prompt: "hello",
		permissionMode: "default",
	});
	const first = reduceRunEvent(state, { type: "text", content: "Hel" });
	const second = reduceRunEvent(first, { type: "text", content: "lo!" });

	expect(second.messages[1]).toEqual({ role: "assistant", text: "Hello!" });
	expect(second.status).toBe("running");
});

test("tool call creates one pending ledger entry; result settles it", () => {
	let state = reduceRunEvent(createRunState(), {
		type: "submitted",
		prompt: "do it",
		permissionMode: "default",
	});
	state = reduceRunEvent(state, {
		type: "tool_call",
		id: "t1",
		name: "Edit",
		input: { file_path: "a.ts" },
	});
	expect(state.ledger).toEqual([
		{
			kind: "tool",
			id: "t1",
			name: "Edit",
			input: { file_path: "a.ts" },
			status: "running",
			result: null,
			isError: false,
		},
	]);
	expect(state.messages).toEqual([{ role: "user", text: "do it" }]);

	// The result updates the SAME entry — no second row, pending → done.
	state = reduceRunEvent(state, {
		type: "tool_result",
		id: "t1",
		name: "Edit",
		isError: false,
		content: "updated",
	});
	expect(state.ledger).toEqual([
		{
			kind: "tool",
			id: "t1",
			name: "Edit",
			input: { file_path: "a.ts" },
			status: "done",
			result: "updated",
			isError: false,
		},
	]);
	expect(state.ledger).toHaveLength(1);
});

test("tool_result matches by id and never touches another tool entry", () => {
	let state = reduceRunEvent(createRunState(), {
		type: "tool_call",
		id: "t1",
		name: "Bash",
		input: { command: "echo a" },
	});
	state = reduceRunEvent(state, {
		type: "tool_call",
		id: "t2",
		name: "Bash",
		input: { command: "echo b" },
	});
	state = reduceRunEvent(state, {
		type: "tool_result",
		id: "t1",
		name: "Bash",
		isError: true,
		content: "boom",
	});

	expect(state.ledger).toHaveLength(2);
	expect(state.ledger[0]).toMatchObject({ id: "t1", status: "done", isError: true, result: "boom" });
	expect(state.ledger[1]).toMatchObject({ id: "t2", status: "running" });
});

test("tool_result without an id settles the most recent running entry", () => {
	let state = reduceRunEvent(createRunState(), {
		type: "tool_call",
		name: "Edit",
		input: { file_path: "a.ts" },
	});
	state = reduceRunEvent(state, {
		type: "tool_call",
		name: "Edit",
		input: { file_path: "b.ts" },
	});
	state = reduceRunEvent(state, {
		type: "tool_result",
		name: "Edit",
		isError: false,
		content: "done",
	});

	expect(state.ledger).toHaveLength(2);
	expect(state.ledger[0]).toMatchObject({ status: "running" });
	expect(state.ledger[1]).toMatchObject({ status: "done", result: "done" });
});

test("stream-json tool_call and TUI tool_start land identically", () => {
	const state = reduceRunEvent(createRunState(), {
		type: "tool_start",
		name: "Write",
		input: { file_path: "src/x.ts" },
	});

	expect(state.ledger).toEqual([
		{
			kind: "tool",
			id: null,
			name: "Write",
			input: { file_path: "src/x.ts" },
			status: "running",
			result: null,
			isError: false,
		},
	]);
});

test("the streamed result line records real context tokens and usage", () => {
	let state = reduceRunEvent(createRunState(), {
		type: "submitted",
		prompt: "hi",
		permissionMode: "default",
	});
	state = reduceRunEvent(state, {
		type: "result",
		session_id: "s-1",
		is_error: false,
		context_tokens: 41230,
		usage: { inputTokens: 100, outputTokens: 50 },
	});

	expect(state.sessionId).toBe("s-1");
	expect(state.contextTokens).toBe(41230);
	expect(state.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
	expect(state.messages).toEqual([{ role: "user", text: "hi" }]);
});

test("the streamed result line marks an errored run without appending prose", () => {
	const state = reduceRunEvent(createRunState(), {
		type: "result",
		session_id: "s-1",
		is_error: true,
	});

	expect(state.isError).toBe(true);
	expect(state.messages).toEqual([]);
});

test("verification events appear in the ledger", () => {
	const state = reduceRunEvent(createRunState(), {
		type: "verification",
		verdict: "PASS",
		evidence: "tests green",
	});

	expect(state.ledger).toContainEqual({
		kind: "verification",
		verdict: "PASS",
		evidence: "tests green",
	});
});

test("error transitions mark the run failed and keep the message", () => {
	const state = reduceRunEvent(createRunState(), {
		type: "error",
		error: "boom",
	});

	expect(state.status).toBe("error");
	expect(state.error).toBe("boom");
	expect(state.messages).toEqual([{ role: "error", text: "boom" }]);
});

test("stream-json error carries the message under content (real CLI shape)", () => {
	// The CLI emits {"type":"error","content":"..."}; the reducer must not
	// treat the missing `error` field as the message (it used to render as
	// undefined/null in the feed).
	const state = reduceRunEvent(createRunState(), {
		type: "error",
		content: "429 status code (no body)",
	});

	expect(state.status).toBe("error");
	expect(state.error).toBe("429 status code (no body)");
	expect(state.messages).toEqual([
		{ role: "error", text: "429 status code (no body)" },
	]);
});

test("stream-json tool_result uses is_error (real CLI shape)", () => {
	let state = reduceRunEvent(createRunState(), {
		type: "tool_call",
		id: "t1",
		name: "Bash",
		input: { command: "false" },
	});
	state = reduceRunEvent(state, {
		type: "tool_result",
		id: "t1",
		name: "Bash",
		content: "exit code 1",
		is_error: true,
	});

	expect(state.ledger).toHaveLength(1);
	expect(state.ledger[0]).toMatchObject({
		status: "done",
		result: "exit code 1",
		isError: true,
	});
});

test("completed records the session id and is honest about the result", () => {
	const state = reduceRunEvent(createRunState(), {
		type: "completed",
		sessionId: "abc123",
		isError: false,
		result: "done",
	});

	expect(state.status).toBe("completed");
	expect(state.sessionId).toBe("abc123");
	expect(state.isError).toBe(false);
	expect(state.messages).toEqual([{ role: "assistant", text: "done" }]);
});

test("cancelled marks the run stopped without claiming success", () => {
	const state = reduceRunEvent(createRunState(), { type: "cancelled" });

	expect(state.status).toBe("cancelled");
	expect(state.isError).toBeFalsy();
});

test("reduceRunEvent returns a new state object and does not mutate", () => {
	const before = createRunState();
	const after = reduceRunEvent(before, { type: "text", content: "x" });

	expect(after).not.toBe(before);
	expect(before.messages).toEqual([]);
});

// PRIVACY BOUNDARY (hard rule): hidden chain-of-thought / provider-internal
// reasoning must NEVER surface in any user-visible channel. The reducer is the
// single funnel for stream events; it must drop these event shapes so nothing
// downstream (conversation, feed ledger, timeline) can ever render them.
test("reduceRunEvent drops hidden reasoning events — never enters feed/timeline", () => {
	let state = createRunState();
	// A normal run: user prompt + one visible assistant chunk.
	state = reduceRunEvent(state, { type: "submitted", prompt: "hi" });
	state = reduceRunEvent(state, { type: "text", content: "visible answer" });

	const baseline = JSON.parse(JSON.stringify(state));

	// Every private-reasoning event shape the provider/CLI might emit. None of
	// these are handled cases, so each must fall through to the default branch
	// and leave state byte-for-byte unchanged.
	const secret = "SECRET_CHAIN_OF_THOUGHT_MUST_NOT_LEAK";
	for (const event of [
		{ type: "thinking", content: secret },
		{ type: "reasoning", content: secret },
		{ type: "reasoning_delta", delta: secret },
		{ type: "thinking_delta", text: secret },
		{ type: "reasoning_content", content: secret },
		{ type: "redacted_reasoning", data: secret },
	]) {
		state = reduceRunEvent(state, event);
	}

	// State is unchanged by any reasoning event.
	expect(state).toEqual(baseline);
	// The secret appears in NONE of the user-visible channels.
	const haystack = JSON.stringify({
		messages: state.messages,
		ledger: state.ledger,
		timeline: state.timeline,
	});
	expect(haystack).not.toContain(secret);
	// Only the legitimately visible content remains.
	expect(state.messages).toEqual([
		{ role: "user", text: "hi" },
		{ role: "assistant", text: "visible answer" },
	]);
	expect(state.ledger).toEqual([]);
});

test("a steered mid-run message joins the chat and the next text opens a new reply", () => {
	let state = reduceRunEvent(createRunState(), { type: "submitted", prompt: "start" });
	state = reduceRunEvent(state, { type: "text", content: "working" });
	state = reduceRunEvent(state, { type: "steered", content: "also the footer" });
	state = reduceRunEvent(state, { type: "text", content: "on it" });
	expect(state.status).toBe("running");
	expect(state.messages.map((m) => [m.role, m.text])).toEqual([
		["user", "start"],
		["assistant", "working"],
		["user", "also the footer"],
		["assistant", "on it"],
	]);
});

test("text after a tool call starts a new paragraph instead of gluing on", () => {
	const run = (events) => events.reduce(reduceRunEvent, createRunState());
	const glued = run([
		{ type: "submitted", prompt: "read calc.py" },
		{ type: "text", content: "Reading the file." },
		{ type: "tool_call", id: "t1", name: "Read", input: {} },
		{ type: "text", content: "## Summary" },
		{ type: "text", content: "\n\nAll good." },
	]);
	expect(glued.messages.at(-1).text).toBe("Reading the file.\n\n## Summary\n\nAll good.");

	const endsWithNewline = run([
		{ type: "submitted", prompt: "x" },
		{ type: "text", content: "Done.\n" },
		{ type: "tool_call", id: "t2", name: "Read", input: {} },
		{ type: "text", content: "- item" },
	]);
	expect(endsWithNewline.messages.at(-1).text).toBe("Done.\n\n- item");

	const noTool = run([
		{ type: "submitted", prompt: "x" },
		{ type: "text", content: "one " },
		{ type: "text", content: "two" },
	]);
	expect(noTool.messages.at(-1).text).toBe("one two");
});
