// Smoke test for repairSession + rewriteSession's send-time sanitize.
// Reproduces the exact 400 shape (orphan tool_result whose owning assistant was
// persisted out of order) and proves repair drops it, preserves timestamps, and
// is a no-op on clean sessions. Also proves rewriteSession never writes a split.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	projectDir,
	readSession,
	repairSession,
	rewriteSession,
} from "../src/session/store.ts";
import type { ConversationMessage } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

// OpenAI-rule validation: every tool message must follow an assistant-with-toolCalls
// (or another tool) whose toolCalls include its id.
function hasOrphan(msgs: ConversationMessage[]): boolean {
	let owned = new Set<string>();
	for (const m of msgs) {
		if (m.type === "assistant") owned = new Set((m.toolCalls ?? []).map((t) => t.id));
		else if (m.type === "tool_result") {
			if (!owned.has(m.toolCallId)) return true;
			owned.delete(m.toolCallId);
		} else owned = new Set();
	}
	return false;
}

const A = (content: string, ids: string[]): ConversationMessage => ({
	type: "assistant", content,
	toolCalls: ids.length ? ids.map((id) => ({ id, name: "WebFetch", input: {} })) : undefined,
});
const TR = (id: string): ConversationMessage => ({
	type: "tool_result", toolCallId: id, toolName: "WebFetch", content: "result",
});

async function main(): Promise<void> {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-rp-"));
	// createSession/appendMessage default their store home to runtimeHome();
	// pin it to the real homedir so an inherited NAKATA_RUNTIME_HOME (operator
	// shell) cannot redirect where the smoke writes and reads session files.
	delete process.env.NAKATA_RUNTIME_HOME;
	delete process.env.SVELKA_RUNTIME_HOME;

	// ── 1. repair an out-of-order session (the real b9cffe9a shape) ─────────────
	console.error("[1] repair out-of-order");
	{
		const h = createSession(cwd);
		appendMessage(h, { type: "user", content: "q" });
		appendMessage(h, A("first", ["A"]));
		appendMessage(h, TR("A"));
		appendMessage(h, TR("B"));        // orphan: owner persisted AFTER it
		appendMessage(h, A("second", ["B"]));
		check("starts with an orphan", hasOrphan(readSession(h.id, cwd)));
		const { removed } = repairSession(h.id, cwd);
		check("repair drops the orphan", removed === 1);
		const after = readSession(h.id, cwd);
		check("no orphan after repair", !hasOrphan(after));
		check("answer content preserved", after.some((m) => m.type === "assistant" && m.content === "second"));
	}

	// ── 2. repair preserves timestamps (unlike rewriteSession) ──────────────────
	console.error("[2] timestamps preserved");
	{
		const h = createSession(cwd);
		appendMessage(h, A("x", ["A"]));
		appendMessage(h, TR("B")); // orphan to force a rewrite
		const beforeTs = (readSession(h.id, cwd)[0] as { timestamp?: string }).timestamp;
		repairSession(h.id, cwd);
		const afterTs = (readSession(h.id, cwd)[0] as { timestamp?: string }).timestamp;
		check("kept message keeps its original timestamp", !!beforeTs && beforeTs === afterTs);
	}

	// ── 3. clean session: no-op (no write, removed 0) ───────────────────────────
	console.error("[3] clean no-op");
	{
		const h = createSession(cwd);
		appendMessage(h, { type: "user", content: "q" });
		appendMessage(h, A("ok", ["A"]));
		appendMessage(h, TR("A"));
		const raw = readFileSync(join(projectDir(cwd, homedir()), `${h.id}.jsonl`), "utf8");
		const { removed } = repairSession(h.id, cwd);
		check("clean session removes nothing", removed === 0);
		const raw2 = readFileSync(join(projectDir(cwd, homedir()), `${h.id}.jsonl`), "utf8");
		check("clean session not rewritten (byte-identical)", raw === raw2);
	}

	// ── 4. rewriteSession sanitizes a split before writing ──────────────────────
	console.error("[4] rewriteSession sanitize");
	{
		const h = createSession(cwd);
		// Simulate a compaction that split a pair: orphan tool_result at the front.
		rewriteSession(h, [TR("X"), { type: "user", content: "hi" }, A("done", [])]);
		check("rewriteSession drops the orphan on write", !hasOrphan(readSession(h.id, cwd)));
	}

	// ── 5. dangling toolCall INSIDE a multi-call turn ───────────────────────────
	// sanitize strips the unanswered call WITHOUT changing the message count
	// (assistant [c1,c2] -> [c1] is one message either way). A length-only
	// "did anything change" guard misses it and leaves the dangling call on disk,
	// which the providers reject. Realistic with parallel tool calls + a mid-turn
	// crash (only the first result persisted).
	console.error("[5] repair a dangling call in a multi-call turn");
	{
		const h = createSession(cwd);
		appendMessage(h, { type: "user", content: "q" });
		appendMessage(h, A("parallel", ["c1", "c2"])); // two calls issued at once
		appendMessage(h, TR("c1")); // only c1 answered; process died before c2's result
		const before = readSession(h.id, cwd);
		check("[5] starts with a dangling call (2 issued, 1 answered)",
			before.some((m) => m.type === "assistant" && m.toolCalls?.length === 2));
		repairSession(h.id, cwd);
		const after = readSession(h.id, cwd);
		const asst = after.find((m) => m.type === "assistant");
		check("[5] dangling call stripped on disk (in-place, count unchanged)",
			asst?.type === "assistant" && asst.toolCalls?.length === 1 && asst.toolCalls[0]?.id === "c1");
	}

	rmSync(projectDir(cwd, homedir()), { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });

	console.error(`\n${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

main();
