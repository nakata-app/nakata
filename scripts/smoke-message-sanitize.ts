#!/usr/bin/env bun
// Focused unit smoke for sanitizeToolPairing: the guard that keeps a corrupted
// conversation history sendable (an orphan tool_result or a dangling toolCall
// makes OpenAI/Anthropic reject the WHOLE request, permanently wedging the
// session on a 400). Providers only exercise it indirectly; this hits the edge
// cases directly: leading orphan, mid-stream orphan, dangling call, partially
// answered multi-call assistant, duplicate tool_result, and interleaving with
// user/system turns.

import { sanitizeToolPairing } from "../src/provider/message-sanitize.ts";
import type { ConversationMessage } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

const user = (content: string): ConversationMessage => ({ type: "user", content });
const asst = (content: string, ids: string[] = []): ConversationMessage =>
	({ type: "assistant", content, toolCalls: ids.map((id) => ({ id, name: "Read", input: {} })) }) as ConversationMessage;
const tr = (toolCallId: string, content = "out"): ConversationMessage =>
	({ type: "tool_result", toolCallId, toolName: "Read", content }) as ConversationMessage;

// Every tool_result in the OUTPUT must answer a toolCall from the immediately
// preceding assistant (skipping sibling tool_results). This is the exact wire
// rule the providers enforce.
function wireValid(msgs: ConversationMessage[]): boolean {
	for (let i = 0; i < msgs.length; i++) {
		const m = msgs[i]!;
		if (m.type !== "tool_result") continue;
		let j = i - 1;
		while (j >= 0 && msgs[j]!.type === "tool_result") j--;
		const owner = msgs[j];
		if (!owner || owner.type !== "assistant") return false;
		const ids = new Set((owner as { toolCalls?: { id: string }[] }).toolCalls?.map((t) => t.id) ?? []);
		if (!ids.has((m as { toolCallId: string }).toolCallId)) return false;
	}
	// And no assistant may keep a toolCall without a following tool_result.
	for (let i = 0; i < msgs.length; i++) {
		const m = msgs[i]!;
		if (m.type !== "assistant") continue;
		const calls = (m as { toolCalls?: { id: string }[] }).toolCalls ?? [];
		for (const c of calls) {
			let answered = false;
			for (let k = i + 1; k < msgs.length && msgs[k]!.type === "tool_result"; k++) {
				if ((msgs[k] as { toolCallId: string }).toolCallId === c.id) { answered = true; break; }
			}
			if (!answered) return false;
		}
	}
	return true;
}

// 1. Leading orphan tool_result (no preceding assistant at all) → dropped.
{
	const out = sanitizeToolPairing([tr("x1"), user("hi")]);
	check("leading orphan tool_result dropped", wireValid(out) && out.length === 1 && out[0]!.type === "user");
}
// 2. Mid-stream orphan (assistant with NO toolCalls, then a tool_result) → dropped.
{
	const out = sanitizeToolPairing([user("q"), asst("thinking"), tr("ghost"), user("q2")]);
	check("mid-stream orphan dropped, rest intact", wireValid(out) && !out.some((m) => m.type === "tool_result"));
}
// 3. Dangling toolCall (assistant issues a call, process died, no result) → call stripped.
{
	const out = sanitizeToolPairing([user("q"), asst("run", ["c1"])]);
	check("dangling toolCall stripped, assistant text kept", wireValid(out) && out.length === 2 && out[1]!.type === "assistant");
}
// 4. Dangling toolCall on an assistant with NO text → assistant dropped entirely.
{
	const out = sanitizeToolPairing([user("q"), asst("", ["c1"])]);
	check("dangling call + empty assistant dropped", wireValid(out) && out.length === 1);
}
// 5. Partially answered multi-call assistant → keep only the answered call.
{
	const out = sanitizeToolPairing([user("q"), asst("do", ["a", "b"]), tr("a")]);
	const survivor = out.find((m) => m.type === "assistant") as { toolCalls?: { id: string }[] } | undefined;
	check("partial multi-call keeps only answered id", wireValid(out) && survivor?.toolCalls?.length === 1 && survivor.toolCalls[0]!.id === "a");
}
// 6. Duplicate tool_result for the same id → the extra is dropped as an orphan.
{
	const out = sanitizeToolPairing([user("q"), asst("do", ["a"]), tr("a"), tr("a")]);
	const trs = out.filter((m) => m.type === "tool_result");
	check("duplicate tool_result de-duped to one", wireValid(out) && trs.length === 1);
}
// 7. tool_result cannot answer across a user boundary.
{
	const out = sanitizeToolPairing([asst("do", ["a"]), user("interrupt"), tr("a")]);
	check("tool_result after a user boundary is an orphan", wireValid(out) && !out.some((m) => m.type === "tool_result"));
}
// 8. Fully valid conversation is passed through unchanged (no false positives).
{
	const input = [user("q"), asst("do", ["a", "b"]), tr("a"), tr("b"), asst("done")];
	const out = sanitizeToolPairing(input);
	check("valid conversation is preserved", wireValid(out) && out.length === input.length);
}
// 9. Purity: the input array is not mutated.
{
	const input = [user("q"), asst("do", ["a"]) /* dangling */];
	const snapshot = JSON.stringify(input);
	sanitizeToolPairing(input);
	check("input is not mutated (pure)", JSON.stringify(input) === snapshot);
}

console.error(`\nsmoke-message-sanitize: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
