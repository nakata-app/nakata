#!/usr/bin/env bun
// Smoke test: sub-agent session SERIALIZATION under concurrent access.
//
// The bug this guards: makeAgentRunner keeps one AgentSession per id with a
// shared `messages` array. A background spawn runs runConversation WITHOUT
// awaiting, and continueAgent mutates the SAME session.messages and starts a
// SECOND runConversation. If two runs overlap, they race the same array: turns
// interleave, snapshots clobber each other, and the accumulated history is
// corrupted (a continuation "forgets" or double-counts turns).
//
// Fix contract: overlapping runs on one session must SERIALIZE. Each run sees a
// consistent history and the final turn count is exactly the number of user
// turns fed in, in order. No network: a deterministic slow mock provider.

import { makeAgentRunner } from "../src/agent/subagent.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolContext } from "../src/tools/types.ts";
import type { CompletionEvent, CompletionRequest } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}
const baseCtx = (): ToolContext => ({ cwd: "/tmp", env: {}, readFileState: new Map() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Slow provider: yields its answer only after a delay, WIDENING the window in
// which two runConversation calls can overlap. The answer encodes the number
// of user turns it was fed, so we can detect interleaving: a correctly
// serialized sequence sees 1, then 2, then 3 user turns, never a repeat or gap.
function slowCountingProvider(delayMs: number): LLMProvider {
	return {
		type: "deepseek",
		model: "fake",
		async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
			const userCount = req.messages.filter((m) => m.type === "user").length;
			// Read the LATEST user prompt so we can vary the delay per turn: this
			// lets us force the LONGER-history run to FINISH FIRST, which is the
			// ordering that makes a last-writer-wins snapshot clobber the shorter
			// run and silently drop a turn.
			const lastUser = [...req.messages].reverse().find((m) => m.type === "user");
			const prompt = typeof lastUser?.content === "string" ? lastUser.content : "";
			// q2 slow, q3 fast: the q3 run (3 turns) completes before the q2 run
			// (2 turns). A correct implementation still ends with q2,q3 both applied.
			const d = prompt === "q2" ? delayMs * 3 : delayMs;
			await sleep(d);
			yield { type: "text", content: `TURNS:${userCount}` };
			yield { type: "done", stopReason: "end_turn" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fake"]; },
	};
}

async function main(): Promise<void> {
	const runner = makeAgentRunner({
		provider: slowCountingProvider(120),
		model: "fake",
		maxTokens: 100,
		buildSystemPrompt: async () => "",
		baseRegistry: new ToolRegistry(),
		baseCtx: baseCtx(),
	});

	// Spawn (inline) to create agent_1 with 1 user turn.
	const s = await runner.spawn({ prompt: "q1" });
	check("spawn sees exactly 1 user turn", s.content.includes("TURNS:1"));

	// Fire TWO continuations WITHOUT awaiting the first — they target the same
	// session and would overlap. Correct behavior: they serialize, so one sees
	// 2 user turns and the next sees 3.
	const p2 = runner.continueAgent({ agentId: "agent_1", prompt: "q2" });
	const p3 = runner.continueAgent({ agentId: "agent_1", prompt: "q3" });
	const [r2, r3] = await Promise.all([p2, p3]);

	const counts = [r2.content, r3.content]
		.map((c) => Number(/TURNS:(\d+)/.exec(c)?.[1] ?? -1))
		.sort((a, b) => a - b);
	// Serialized: the two runs saw 2 and 3 user turns (in some completion order).
	// Raced: both would see 2 (or 2 and 2), or a snapshot clobber yields a gap.
	check(
		`overlapping continuations serialize (saw turn counts ${counts.join(",")}, expected 2,3)`,
		counts[0] === 2 && counts[1] === 3,
	);

	// After the dust settles, a fresh continuation must see EXACTLY 4 user turns
	// (q1,q2,q3,q4) — proving no turn was lost or duplicated by the overlap.
	const r4 = await runner.continueAgent({ agentId: "agent_1", prompt: "q4" });
	check(
		`history is intact after the race (saw ${r4.content}, expected TURNS:4)`,
		r4.content.includes("TURNS:4"),
	);

	// ── The ORIGINAL bug scenario: a background spawn that is still running when
	// a SendMessage (continueAgent) arrives. Background spawn returns immediately
	// without awaiting the run, so the continuation lands mid-run and must
	// serialize behind it instead of racing session.messages.
	{
		const bg = await runner.spawn({ prompt: "b1", isolation: "background" });
		const bgId = bg.agentId!;
		check("background spawn returns an id immediately", typeof bgId === "string" && bgId.length > 0);
		// Immediately (run almost certainly still in flight) fire a continuation.
		const cont = await runner.continueAgent({ agentId: bgId, prompt: "b2" });
		check(
			`background run + immediate continuation serializes (saw ${cont.content}, expected TURNS:2)`,
			cont.content.includes("TURNS:2"),
		);
		// And a follow-up sees all three turns (b1 from the background run, b2, b3).
		const cont2 = await runner.continueAgent({ agentId: bgId, prompt: "b3" });
		check(
			`background history accumulates (saw ${cont2.content}, expected TURNS:3)`,
			cont2.content.includes("TURNS:3"),
		);
	}

	console.error(`\nsmoke-subagent-race: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-subagent-race] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
