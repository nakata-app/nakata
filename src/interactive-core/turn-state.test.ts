import { expect, test } from "bun:test";
import { createTurnState, mergeSessionDiff } from "./turn-state.ts";

test("TRANSCRIPT ORDERING INVARIANT: post-tool text resumes into the same row", () => {
	// A tool call interrupts but does NOT close the assistant row: text after
	// the tool_result resumes into the SAME row above the tool card, so a
	// sentence is never split.
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "text", content: "before " });
	state.apply({ type: "tool_start", id: "call-1", name: "Read", preview: "/tmp/example.ts" });
	state.apply({ type: "tool_finish", id: "call-1", content: "ok", isError: false });
	state.apply({ type: "text", content: "after" });

	expect(state.snapshot().rows.map(row => ({ kind: row.kind, content: row.content, status: row.status, preview: row.preview }))).toEqual([
		{ kind: "assistant", content: "before after", status: "live", preview: undefined },
		// The tool card sits below the single whole prose row.
		{ kind: "tool", content: "ok", status: "complete", preview: "/tmp/example.ts" },
	]);
});

test("an event with no visible effect does not advance the snapshot", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });

	state.apply({
		type: "tool_finish",
		id: "missing-call",
		content: "ignored",
		isError: false,
	});

	expect(state.snapshot()).toEqual({
		version: 0,
		rows: [],
		hiddenRows: 0,
		sessionDiff: { add: 0, del: 0 },
	});
});

test("user event appends a complete user row and seals live assistant", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "text", content: "assistant draft" });
	state.apply({ type: "user", content: "my prompt" });

	const rows = state.snapshot().rows;
	expect(rows.map((r) => [r.kind, r.content, r.status])).toEqual([
		["assistant", "assistant draft", "complete"],
		["user", "my prompt", "complete"],
	]);
});

test("user rows retain bounded attachment metadata without image payload bytes", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({
		type: "user",
		content: "inspect [Image #1] and [Video #1]",
		attachments: [
			{
				kind: "image",
				name: "reference.png",
				mediaType: "image/png",
				path: "/Users/dev/Desktop/reference.png",
				width: 1200,
				height: 800,
				sizeBytes: 4096,
			},
			{
				kind: "video",
				name: "clip.mp4",
				mediaType: "video/mp4",
				path: "/Users/dev/Desktop/clip.mp4",
				sizeBytes: 8192,
			},
		],
	});

	const user = state.snapshot().rows[0]!;
	expect(user.attachments?.map((attachment) => attachment.kind)).toEqual([
		"image",
		"video",
	]);
	expect(JSON.stringify(user)).not.toContain("base64");
});

test("user and assistant rows retain wall-clock timestamps", () => {
	const times = [1_700_000_000_000, 1_700_000_001_000];
	const state = createTurnState({
		maxRows: 20,
		maxLiveTextBytes: 1_024,
		now: () => times.shift()!,
	});
	state.apply({
		type: "user",
		content: "resumed prompt",
		createdAt: 1_600_000_000_000,
	});
	state.apply({ type: "text", content: "new answer" });
	expect(state.snapshot().rows.map((row) => row.createdAt)).toEqual([
		1_600_000_000_000,
		1_700_000_000_000,
	]);
});

test("the transcript byte budget evicts only complete oldest rows", () => {
	const state = createTurnState({
		maxRows: 20,
		maxLiveTextBytes: 100,
		maxTranscriptBytes: 10,
	});
	// A finalized first turn (sealed by `finish`), then a fresh live assistant.
	// The oldest COMPLETE assistant row is the only eviction candidate; the live
	// tail is retained. (A tool call no longer splits prose, so this uses `finish`
	// to produce two genuinely separate turns.)
	state.apply({ type: "text", content: "aaaa" });
	state.apply({ type: "tool_start", id: "call-1", name: "Read" });
	state.apply({
		type: "tool_finish",
		id: "call-1",
		content: "bbbb",
		isError: false,
	});
	state.apply({ type: "finish" });
	state.apply({ type: "user", content: "next" });
	state.apply({ type: "text", content: "cc" });

	const snapshot = state.snapshot();
	// The oldest complete rows (assistant "aaaa", tool "bbbb", user "next") are
	// evicted under the tight byte budget; the live tail "cc" is kept.
	expect(snapshot.rows.at(-1)).toMatchObject({ kind: "assistant", content: "cc", status: "live" });
	expect(snapshot.hiddenRows).toBeGreaterThanOrEqual(1);
});

test("setShowAll suspends trimming and re-trims on restore", () => {
	const state = createTurnState({
		maxRows: 4,
		maxLiveTextBytes: 100,
		maxTranscriptBytes: 40,
	});
	for (let i = 0; i < 8; i++) {
		state.apply({ type: "text", content: `message ${i} ` });
		state.apply({ type: "finish" });
	}
	// Without showAll, the bounded budget trims old rows out of the window.
	const boundedHidden = state.snapshot().hiddenRows;
	expect(boundedHidden).toBeGreaterThan(0);
	const boundedRows = state.snapshot().rows.length;
	expect(boundedRows).toBeLessThanOrEqual(4);

	state.setShowAll(true);
	for (let i = 0; i < 4; i++) {
		state.apply({ type: "text", content: `more ${i} ` });
		state.apply({ type: "finish" });
	}
	// showAll brings the RETIRED rows back into the snapshot: the full retained
	// history is now reachable (this is the manual-scroll fix — trimmed rows are
	// no longer destroyed), so the visible count exceeds the bounded budget and
	// nothing reads as hidden.
	const snap = state.snapshot();
	expect(snap.rows.length).toBeGreaterThan(boundedRows);
	expect(snap.hiddenRows).toBe(0);

	state.setShowAll(false);
	// Restoring re-bounds the window to the budget and hides the older rows again.
	const restored = state.snapshot();
	expect(restored.rows.length).toBeLessThanOrEqual(4);
	expect(restored.hiddenRows).toBeGreaterThan(0);
});

test("manual-scroll fix: retired rows are recoverable, not destroyed", () => {
	const state = createTurnState({ maxRows: 3, maxLiveTextBytes: 100 });
	for (let i = 0; i < 10; i++) {
		state.apply({ type: "user", content: `msg ${i}` });
		state.apply({ type: "text", content: `reply ${i}` });
		state.apply({ type: "finish" });
	}
	// Bounded view holds only the tail; the oldest messages are trimmed.
	const bounded = state.snapshot();
	expect(bounded.rows.some((r) => r.content.includes("msg 0"))).toBe(false);
	// Lifting the window (scroll up / Ctrl+T) makes the oldest message reachable
	// again instead of being lost forever.
	state.setShowAll(true);
	const full = state.snapshot();
	expect(full.rows.some((r) => r.content.includes("msg 0"))).toBe(true);
});

test("dismissLastCommandOutput drops the dismissible system+user pair", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "user", content: "/help" });
	state.apply({
		type: "system",
		content: "help output",
		isError: false,
		dismissOnEsc: true,
	});
	state.apply({ type: "user", content: "real question" });
	state.apply({ type: "text", content: "real answer" });
	state.apply({ type: "finish" });

	// The dismissible pair is NOT at the end (a real exchange followed), so
	// Esc must not reach back and delete it.
	state.dismissLastCommandOutput();
	expect(state.snapshot().rows.length).toBe(4);

	// Now make the pair the last rows again and dismiss.
	const state2 = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state2.apply({ type: "user", content: "/status" });
	state2.apply({
		type: "system",
		content: "status output",
		isError: false,
		dismissOnEsc: true,
	});
	state2.dismissLastCommandOutput();
	expect(state2.snapshot().rows.length).toBe(0);

	// A non-dismissible system row is never removed.
	const state3 = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state3.apply({ type: "user", content: "/whatever" });
	state3.apply({ type: "system", content: "kept", isError: false });
	state3.dismissLastCommandOutput();
	expect(state3.snapshot().rows.length).toBe(2);
});

test("apply returns the current version without materializing a snapshot", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });

	expect(state.apply({ type: "text", content: "a" })).toBe(1);
	expect(
		state.apply({
			type: "tool_finish",
			id: "missing-call",
			content: "ignored",
			isError: false,
		}),
	).toBe(1);
});

test("completed thinking duration is frozen when answer text begins", () => {
	const times = [1_000, 1_500, 9_000];
	const state = createTurnState({
		maxRows: 20,
		maxLiveTextBytes: 100,
		now: () => times.shift()!,
	});
	state.apply({ type: "thinking", content: "plan" });
	state.apply({ type: "text", content: "answer" });

	const first = state.snapshot().rows[0]!;
	const second = state.snapshot().rows[0]!;
	expect(first).toMatchObject({
		kind: "thinking",
		content: "plan",
		status: "complete",
		durationMs: 500,
	});
	expect(second.durationMs).toBe(500);
});

test("a system error preserves the live assistant row and remains visible", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "text", content: "partial" });
	state.apply({ type: "system", content: "error: failed", isError: true });

	expect(
		state.snapshot().rows.map(row => [row.kind, row.content, row.status]),
	).toEqual([
		["assistant", "partial", "live"],
		["system", "error: failed", "error"],
	]);
});

test("finish seals the final live assistant row", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "text", content: "answer" });

	state.apply({ type: "finish" });

	expect(state.snapshot().rows[0]).toMatchObject({
		kind: "assistant",
		content: "answer",
		status: "complete",
	});
});

test("activity seals prior live rows and pushes a static narration row", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "thinking", content: "internal reasoning" });
	state.apply({ type: "activity", message: "Şimdi dosyayı okuyorum", phase: "investigating", importance: "major" });
	state.apply({ type: "activity", message: "Kısa", phase: "implementing", importance: "quiet" });

	const rows = state.snapshot().rows;
	// thinking sealed (complete), then the two activity rows in order.
	expect(rows[0]).toMatchObject({ kind: "thinking", status: "complete" });
	expect(rows[1]).toMatchObject({
		kind: "activity",
		content: "Şimdi dosyayı okuyorum",
		status: "complete",
	});
	expect(rows[2]).toMatchObject({
		kind: "activity",
		content: "Kısa",
		status: "complete",
	});
});

test("activity between text and a tool preserves the single assistant row", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "text", content: "Bakıyorum" });
	state.apply({ type: "activity", message: "Şimdi okuyorum", phase: "investigating" });
	state.apply({ type: "tool_start", id: "t1", name: "Read" });

	expect(state.snapshot().rows.map((row) => [row.kind, row.status])).toEqual([
		["assistant", "live"],
		["activity", "complete"],
		["tool", "live"],
	]);
});

test("TRANSCRIPT ORDERING INVARIANT: narration + tool rows do not split prose", () => {
	// text → activity(narration) → tool → text: the assistant prose remains
	// one logical row; the activity/tool cards remain visible after it.
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "text", content: "before " });
	state.apply({ type: "activity", message: "Şimdi okuyorum", phase: "investigating" });
	state.apply({ type: "tool_start", id: "t1", name: "Read", preview: "/tmp/a.ts" });
	state.apply({ type: "tool_finish", id: "t1", content: "ok", isError: false });
	state.apply({ type: "text", content: "after" });

	expect(state.snapshot().rows.map((row) => ({ kind: row.kind, content: row.content, status: row.status }))).toEqual([
		{ kind: "assistant", content: "before after", status: "live" },
		{ kind: "activity", content: "Şimdi okuyorum", status: "complete" },
		{ kind: "tool", content: "ok", status: "complete" },
	]);
});

test("toggleCollapsed flips all rows of a kind and bumps version", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "thinking", content: "plan" });
	state.apply({ type: "text", content: "answer" });
	state.apply({ type: "tool_start", id: "t1", name: "Read" });
	state.apply({ type: "tool_finish", id: "t1", content: "ok", isError: false });

	// Thinking starts COLLAPSED; tools start OPEN (first toggle folds them too).
	const v0 = state.snapshot().version;
	expect(state.snapshot().rows[0]!.collapsed).toBe(true);
	const v1 = state.toggleCollapsed("thinking");
	expect(v1).toBeGreaterThan(v0);
	expect(state.snapshot().rows[0]!.collapsed).toBe(false);
	expect(state.snapshot().rows[1]!.collapsed).toBeUndefined();

	expect(state.snapshot().rows[2]!.collapsed).toBe(false); // tool open by default
	const v2 = state.toggleCollapsed("tool");
	expect(v2).toBeGreaterThan(v1);
	expect(state.snapshot().rows[2]!.collapsed).toBe(true); // toggled -> folded

	state.toggleCollapsed("thinking");
	expect(state.snapshot().rows[0]!.collapsed).toBe(true);
});

test("stable row expansion survives live updates", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "tool_start", id: "read-1", name: "Read", preview: "src/a.ts" });
	const id = state.snapshot().rows[0]!.id;
	// tool starts open; toggling the single row folds it, and that per-row state
	// survives live output updates.
	expect(state.snapshot().rows[0]!.collapsed).toBe(false);
	state.toggleRowCollapsed(id);
	state.apply({ type: "tool_output", id: "read-1", chunk: "progress" });
	const updated = state.snapshot().rows[0]!;
	expect(updated.id).toBe(id);
	expect(updated.collapsed).toBe(true);
});

test("tool results start OPEN so the user always sees output (Ctrl+O folds)", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "tool_start", id: "q1", name: "AskUserQuestion" });
	state.apply({ type: "tool_start", id: "r1", name: "Read" });

	expect(state.snapshot().rows.map((row) => row.collapsed)).toEqual([false, false]);
});

test("diff-bearing edit tools also start expanded (change card renders)", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "tool_start", id: "e1", name: "Edit", diff: "-old\n+new" });
	state.apply({ type: "tool_start", id: "r1", name: "Read" });

	expect(state.snapshot().rows[0]!.collapsed).toBe(false);
	expect(state.snapshot().rows[1]!.collapsed).toBe(false);
});

test("toggleCollapsed folds the tool family; future rows follow the fold", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	const v = state.snapshot().version;
	// default is open; one toggle folds the family
	expect(state.toggleCollapsed("tool")).toBeGreaterThan(v);
	state.apply({ type: "tool_start", id: "later", name: "Read" });
	expect(state.snapshot().rows[0]!.collapsed).toBe(true);
});

test("setCollapsed gives /thinking an explicit idempotent view state and clear resets thinking OFF", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	expect(state.thinkingCollapsed).toBe(true);
	state.setCollapsed("thinking", true);
	state.apply({ type: "thinking", content: "later reasoning" });
	expect(state.snapshot().rows[0]!.collapsed).toBe(true);
	state.setCollapsed("thinking", false);
	expect(state.thinkingCollapsed).toBe(false);
	expect(state.snapshot().rows[0]!.collapsed).toBe(false);
	// Switching or clearing sessions must restore Thinking to default OFF (collapsed).
	state.clear();
	expect(state.thinkingCollapsed).toBe(true);
	state.apply({ type: "thinking", content: "fresh session reasoning" });
	expect(state.snapshot().rows[0]!.collapsed).toBe(true);
});

test("edit diffs stay visible and session totals survive transcript trimming", () => {
	const state = createTurnState({ maxRows: 1, maxLiveTextBytes: 100 });
	state.apply({
		type: "tool_start",
		id: "edit-1",
		name: "Edit",
		preview: "src/a.ts",
		diff: "-old\n+new\n+extra",
	});
	expect(state.snapshot().rows[0]).toMatchObject({
		kind: "tool",
		diff: "-old\n+new\n+extra",
	});
	state.apply({ type: "tool_finish", id: "edit-1", content: "ok", isError: false });
	state.apply({ type: "user", content: "next" });
	expect(state.snapshot().rows).toHaveLength(1);
	expect(state.snapshot().sessionDiff).toEqual({ add: 2, del: 1 });
});

test("a retried tool id updates instead of duplicating rows or diff totals", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "tool_start", id: "same", name: "Edit", diff: "-a\n+b" });
	state.apply({ type: "tool_start", id: "same", name: "Edit", diff: "-a\n+b\n+c" });
	expect(state.snapshot().rows).toHaveLength(1);
	expect(state.snapshot().sessionDiff).toEqual({ add: 2, del: 1 });
});

test("clear drops rows, live buffers, hidden count, and the session diff tally", () => {
	const state = createTurnState({ maxRows: 1, maxLiveTextBytes: 100 });
	state.apply({ type: "tool_start", id: "edit", name: "Edit", diff: "-a\n+b" });
	state.apply({ type: "tool_finish", id: "edit", content: "ok", isError: false });
	state.apply({ type: "text", content: "live" });
	expect(state.snapshot().hiddenRows).toBe(1);

	const before = state.snapshot().version;
	expect(state.clear()).toBeGreaterThan(before);
	expect(state.snapshot()).toEqual({
		version: before + 1,
		rows: [],
		hiddenRows: 0,
		sessionDiff: { add: 0, del: 0 },
	});
});

test("compaction can clear visible rows while preserving the permanent diff catalog", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({ type: "tool_start", id: "edit", name: "Edit", diff: "-a\n+b" });
	state.apply({ type: "tool_finish", id: "edit", content: "ok", isError: false });
	state.clear({ preserveSessionDiff: true });
	expect(state.snapshot().sessionDiff).toEqual({ add: 1, del: 1 });

	state.apply({ type: "tool_start", id: "edit", name: "Edit", diff: "-a\n+b" });
	expect(state.snapshot().sessionDiff).toEqual({ add: 1, del: 1 });
	state.apply({ type: "tool_start", id: "edit-2", name: "Edit", diff: "+c" });
	expect(state.snapshot().sessionDiff).toEqual({ add: 2, del: 1 });
});

test("session diff counts omitted large diff summaries and ignores unified file headers", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 100 });
	state.apply({
		type: "tool_start",
		id: "big-write",
		name: "Write",
		diff: "[diff preview omitted: 92400 input characters (+1840 -0)]",
	});
	state.apply({
		type: "tool_start",
		id: "unified",
		name: "Edit",
		diff: "--- a/foo.ts\n+++ b/foo.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n+more",
	});
	expect(state.snapshot().sessionDiff).toEqual({ add: 1842, del: 1 });
});

test("mergeSessionDiff combines live tool tallies with persisted git codeChanges without doubling", () => {
	expect(mergeSessionDiff({ add: 10, del: 2 }, { added: 0, removed: 0 })).toEqual({ add: 10, del: 2 });
	expect(mergeSessionDiff({ add: 0, del: 0 }, { added: 120, removed: 15 })).toEqual({ add: 120, del: 15 });
	expect(mergeSessionDiff({ add: 10, del: 2 }, { added: 10, removed: 2 })).toEqual({ add: 10, del: 2 });
	expect(mergeSessionDiff({ add: 10, del: 2 }, { added: 60, removed: 5 })).toEqual({ add: 60, del: 5 });
});

test("transcript byte budget includes tool previews, diffs, plans and attachments", () => {
	const state = createTurnState({
		maxRows: 20,
		maxLiveTextBytes: 100,
		maxTranscriptBytes: 80,
	});
	state.apply({
		type: "tool_start",
		id: "large-metadata",
		name: "Edit",
		preview: "p".repeat(60),
		diff: `+${"d".repeat(60)}`,
		planItems: [{ text: "plan".repeat(20), status: "pending" }],
	});
	state.apply({
		type: "tool_finish",
		id: "large-metadata",
		content: "",
		isError: false,
	});
	state.apply({
		type: "user",
		content: "next",
		attachments: [
			{ kind: "image", name: "n".repeat(60), mediaType: "image/png" },
		],
	});
	expect(state.snapshot().rows.map((row) => row.kind)).toEqual(["user"]);
	expect(state.snapshot().hiddenRows).toBe(1);
});

test("long live output rolls to the bounded tail instead of aborting the turn", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 8 });
	expect(() => {
		state.apply({ type: "text", content: "12345678" });
		state.apply({ type: "text", content: "90" });
	}).not.toThrow();
	expect(state.snapshot().rows[0]!.content).toBe("34567890");
});

test("tool_output streams into a live tool row and is bounded to the tail", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "tool_start", id: "bash-1", name: "Bash", preview: "ls -la" });
	state.apply({ type: "tool_output", id: "bash-1", chunk: "total 24\n" });
	state.apply({ type: "tool_output", id: "bash-1", chunk: "drwxr-xr-x  me staff" });
	state.apply({ type: "tool_output", id: "bash-1", chunk: "  96 Aug 13 00:49 .\n" });

	const rows = state.snapshot().rows;
	const row = rows.find((r) => r.kind === "tool")!;
	expect(row.status).toBe("live");
	expect(row.content).toBe("total 24\ndrwxr-xr-x  me staff  96 Aug 13 00:49 .\n");

	// A chatty stream is capped to the bounded tail (MAX_TOOL_LIVE_CHARS).
	const big = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	big.apply({ type: "tool_start", id: "t", name: "Bash" });
	const chunk = "x".repeat(4000) + "\n";
	for (let i = 0; i < 4; i++) big.apply({ type: "tool_output", id: "t", chunk });
	const content = big.snapshot().rows.find((r) => r.kind === "tool")!.content;
	expect(content.length).toBeLessThanOrEqual(6_000 + 4); // cap + trailing chunk slack
	expect(content.startsWith("x")).toBe(true); // tail kept, not head
});

test("tool_output is ignored once the tool finished; tool_finish replaces content", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "tool_start", id: "t1", name: "Bash", preview: "make" });
	state.apply({ type: "tool_output", id: "t1", chunk: "compiling..." });
	state.apply({ type: "tool_finish", id: "t1", content: "done", isError: false });
	state.apply({ type: "tool_output", id: "t1", chunk: "late chunk" });

	const row = state.snapshot().rows.find((r) => r.kind === "tool")!;
	expect(row.status).toBe("complete");
	expect(row.content).toBe("done");

	// Unknown ids are ignored silently.
	const before = state.snapshot().version;
	state.apply({ type: "tool_output", id: "nope", chunk: "x" });
	expect(state.snapshot().version).toBe(before);
});

test("tool_output resolves \\r carriage returns in place for live progress bars", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "tool_start", id: "m1", name: "mcp__mnemonics__mnemonics_retrieve" });
	state.apply({ type: "tool_output", id: "m1", chunk: "Loading weights ░░░░░░░░░░ 0%" });
	state.apply({ type: "tool_output", id: "m1", chunk: "\rLoading weights █████░░░░░ 45%" });
	expect(state.snapshot().rows.find((r) => r.name === "mcp__mnemonics__mnemonics_retrieve")!.content).toBe(
		"Loading weights █████░░░░░ 45%",
	);
	state.apply({ type: "tool_output", id: "m1", chunk: "\rLoading weights ██████████ 100%\n" });
	expect(state.snapshot().rows.find((r) => r.name === "mcp__mnemonics__mnemonics_retrieve")!.content).toBe(
		"Loading weights ██████████ 100%\n",
	);

	// Trailing \r (tqdm style) keeps visible frame until overwritten, then replaces cleanly.
	state.apply({ type: "tool_start", id: "b1", name: "Bash" });
	state.apply({ type: "tool_output", id: "b1", chunk: "Fetching\nLoading files: 10%|\r" });
	state.apply({ type: "tool_output", id: "b1", chunk: "Loading files: 80%|\r" });
	state.apply({ type: "tool_output", id: "b1", chunk: "\nDone\n" });
	expect(state.snapshot().rows.find((r) => r.name === "Bash")!.content).toBe(
		"Fetching\nLoading files: 80%|\nDone\n",
	);
});

test("a plan refresh updates the last plan card in place instead of stacking a new one", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });

	state.apply({
		type: "tool_start",
		id: "plan-1",
		name: "update_plan",
		planItems: [
			{ text: "Fix the terminal", status: "in_progress" },
			{ text: "Verify PTY", status: "pending" },
		],
	});
	state.apply({
		type: "tool_start",
		id: "plan-2",
		name: "update_plan",
		planItems: [
			{ text: "Fix the terminal", status: "completed" },
			{ text: "Verify PTY", status: "in_progress" },
		],
	});

	const rows = state.snapshot().rows.filter((row) => row.kind === "tool");
	expect(rows).toHaveLength(1);
	expect(rows[0]!.planItems).toEqual([
		{ text: "Fix the terminal", status: "completed" },
		{ text: "Verify PTY", status: "in_progress" },
	]);

	// The consolidated card stays live while the turn runs; a later TodoWrite
	// refresh also lands on the SAME card. A tool_finish for the refresh's own
	// id seals the card to complete (never left live forever).
	state.apply({ type: "tool_start", id: "task-1", name: "TodoWrite", planItems: [{ text: "Verify PTY", status: "in_progress" }] });
	state.apply({ type: "tool_finish", id: "plan-1", content: "ok", isError: false });

	const cards = state.snapshot().rows.filter((row) => row.kind === "tool");
	expect(cards).toHaveLength(1);
	expect(cards[0]!.planItems).toEqual([{ text: "Verify PTY", status: "in_progress" }]);
	expect(cards[0]!.status).toBe("complete");
});

test("a non-plan tool never merges into the plan card", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "tool_start", id: "plan-1", name: "update_plan", planItems: [{ text: "A", status: "pending" }] });
	state.apply({ type: "tool_start", id: "read-1", name: "Read", preview: "/tmp/x.ts" });

	const rows = state.snapshot().rows.filter((row) => row.kind === "tool");
	expect(rows).toHaveLength(2);
});

test("a new user turn starts a fresh plan card instead of reusing the old turn's one", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "tool_start", id: "plan-1", name: "update_plan", planItems: [{ text: "Old turn task", status: "in_progress" }] });
	state.apply({ type: "tool_finish", id: "plan-1", content: "done", isError: false });
	state.apply({ type: "user", content: "next request" });

	state.apply({ type: "tool_start", id: "plan-2", name: "update_plan", planItems: [{ text: "New turn task", status: "in_progress" }] });

	const rows = state.snapshot().rows.filter((row) => row.kind === "tool");
	expect(rows).toHaveLength(2);
	expect(rows[0]!.planItems).toEqual([{ text: "Old turn task", status: "in_progress" }]);
	expect(rows[1]!.planItems).toEqual([{ text: "New turn task", status: "in_progress" }]);
});

test("TERMINAL REASONING: a turn with no assistant prose flags its trailing reasoning block", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 4_096 });
	state.apply({ type: "user", content: "soru" });
	state.apply({ type: "thinking", content: "cevap reasoning kanalinda" });
	// The terminal verdict lands as a system row BEFORE `finish` (the run-turn
	// finally block applies finish last); it must not hide the reasoning row.
	state.apply({ type: "system", content: "Yanıt metni üretilmedi", isError: true });
	state.apply({ type: "finish" });

	const thinking = state.snapshot().rows.filter((row) => row.kind === "thinking");
	expect(thinking).toHaveLength(1);
	expect(thinking[0]!.reasoningOnly).toBe(true);
});

test("the engine's empty-turn reasoning fallback is flagged (tools ran, no text)", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 4_096 });
	state.apply({ type: "user", content: "soru" });
	state.apply({ type: "tool_start", id: "read-1", name: "Read", preview: "/tmp/x.ts" });
	state.apply({ type: "tool_finish", id: "read-1", content: "ok", isError: false });
	// engine.ts re-stages the reasoning as a thinking row when the turn would end empty.
	state.apply({ type: "thinking", content: "okudum, cevap su: 42" });
	state.apply({ type: "finish" });

	const thinking = state.snapshot().rows.filter((row) => row.kind === "thinking");
	expect(thinking[0]!.reasoningOnly).toBe(true);
});

test("an assistant answer never marks its reasoning as the only output", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 4_096 });
	state.apply({ type: "user", content: "soru" });
	state.apply({ type: "thinking", content: "düşünüyorum" });
	state.apply({ type: "text", content: "cevap" });
	state.apply({ type: "finish" });

	const rows = state.snapshot().rows;
	expect(rows.filter((row) => row.kind === "assistant")).toHaveLength(1);
	expect(rows.filter((row) => row.kind === "thinking")[0]!.reasoningOnly).toBeUndefined();
});

test("a turn ending on a tool card is not labelled terminal reasoning", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 4_096 });
	state.apply({ type: "user", content: "soru" });
	state.apply({ type: "thinking", content: "düşünüyorum" });
	state.apply({ type: "tool_start", id: "read-1", name: "Read", preview: "/tmp/x.ts" });
	state.apply({ type: "tool_finish", id: "read-1", content: "ok", isError: false });
	state.apply({ type: "finish" });

	const rows = state.snapshot().rows;
	expect(rows.filter((row) => row.kind === "thinking")[0]!.reasoningOnly).toBeUndefined();
});

test("the flag is per turn: the next turn's answer clears it", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 4_096 });
	state.apply({ type: "user", content: "soru 1" });
	state.apply({ type: "thinking", content: "yanıt reasoning kanalinda" });
	state.apply({ type: "finish" });
	state.apply({ type: "user", content: "soru 2" });
	state.apply({ type: "thinking", content: "düşünüyorum" });
	state.apply({ type: "text", content: "gerçek cevap" });
	state.apply({ type: "finish" });

	const thinking = state.snapshot().rows.filter((row) => row.kind === "thinking");
	expect(thinking).toHaveLength(2);
	expect(thinking[0]!.reasoningOnly).toBe(true);
	expect(thinking[1]!.reasoningOnly).toBeUndefined();
});

test("tool_output tail cap never starts on an orphaned low surrogate", () => {
	const state = createTurnState({ maxRows: 20, maxLiveTextBytes: 1_024 });
	state.apply({ type: "tool_start", id: "t", name: "Bash" });
	// Length 6003 clamps to the last 6000 UTF-16 units, which would start on the
	// low surrogate of the emoji without the boundary guard.
	state.apply({ type: "tool_output", id: "t", chunk: `aa😀${"b".repeat(5999)}` });
	const content = state.snapshot().rows.find((r) => r.kind === "tool")!.content;
	const first = content.charCodeAt(0);
	expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
	expect(content.length).toBeLessThanOrEqual(6_000);
});

test("10WH incremental transcriptBytes maintains exact UTF-8 byte parity across mutations, attachments, tool_output, and trims", () => {
	const exactBytes = (rows: ReturnType<ReturnType<typeof createTurnState>["snapshot"]>["rows"]) => {
		let total = 0;
		for (const r of rows) {
			total += Buffer.byteLength(r.content, "utf8");
			if (r.name) total += Buffer.byteLength(r.name, "utf8");
			if (r.preview) total += Buffer.byteLength(r.preview, "utf8");
			if (r.diff) total += Buffer.byteLength(r.diff, "utf8");
			for (const p of r.planItems ?? []) {
				total += Buffer.byteLength(p.text, "utf8");
				total += Buffer.byteLength(p.status, "utf8");
			}
			if (r.attachments?.length) {
				total += Buffer.byteLength(JSON.stringify(r.attachments), "utf8");
			}
		}
		return total;
	};

	const byteLimit = 220;
	const state = createTurnState({ maxRows: 50, maxLiveTextBytes: 64, maxTranscriptBytes: byteLimit });
	// Multi-byte UTF-8 user with attachments
	state.apply({
		type: "user",
		content: "şğıöüç 🧠 漢字",
		attachments: [{ kind: "image", name: "a.png", mediaType: "image/png" }],
	});
	// Dismissible command pair
	state.apply({ type: "user", content: "/help" });
	state.apply({ type: "system", content: "help text", isError: false, dismissOnEsc: true });
	state.dismissLastCommandOutput();
	// Removable system row
	state.apply({ type: "system", content: "[banner] temp", isError: false });
	state.removeSystemRows("[banner]");
	// Live thinking + assistant + tool_output + tool_finish + plan consolidation + activity update
	state.apply({ type: "thinking", content: "düşünce 🧠" });
	state.apply({ type: "text", content: "cevap " });
	state.apply({ type: "activity", id: "act-1", message: "ilk" });
	state.apply({ type: "activity", id: "act-1", message: "güncel 🚀" });
	state.apply({
		type: "tool_start",
		id: "p1",
		name: "TodoWrite",
		planItems: [{ text: "step 1", status: "in_progress" }],
	});
	state.apply({
		type: "tool_start",
		id: "p1",
		name: "TodoWrite",
		planItems: [{ text: "step 1", status: "completed" }],
	});
	state.apply({ type: "tool_finish", id: "p1", content: "done", isError: false });
	state.apply({ type: "tool_start", id: "b1", name: "Bash", preview: "ls" });
	state.apply({ type: "tool_output", id: "b1", chunk: "progress 10%\rprogress 50%" });
	state.apply({ type: "tool_finish", id: "b1", content: "final output", isError: false });
	state.apply({ type: "text", content: "devam 🧠 ".repeat(10) });
	state.apply({ type: "finish" });

	// Now push rows that cross byteLimit incrementally and verify total <= byteLimit
	// (except when only 1 row remains or leading row is live).
	for (let i = 0; i < 15; i++) {
		state.apply({ type: "user", content: `msg ${i} 🌟` });
		state.apply({ type: "text", content: `reply ${i} ` });
		state.apply({ type: "finish" });
		const snap = state.snapshot();
		const actual = exactBytes(snap.rows);
		expect(actual).toBeLessThanOrEqual(byteLimit);
	}

	// Verify clear resets cachedTranscriptBytes cleanly so small subsequent rows are never wrongly evicted
	state.clear();
	state.apply({ type: "user", content: "fresh" });
	state.apply({ type: "text", content: "ok" });
	state.apply({ type: "finish" });
	expect(state.snapshot().rows).toHaveLength(2);
	expect(state.snapshot().hiddenRows).toBe(0);
});
