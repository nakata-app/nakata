#!/usr/bin/env bun
// Smoke test: sub-agent CONTINUATION (B-3). Two layers, both real:
//   1. The SendMessage tool: input validation, refusal when no continueAgent is
//      wired, and delegation to ctx.continueAgent (mirrors smoke-agent).
//   2. makeAgentRunner end-to-end with a fake provider, proving the SAME
//      sub-agent's conversation is REPLAYED on continue (the whole point): the
//      provider answers "REMEMBERED" only if the prior turn is in its message
//      history, "FORGOT" if continuation started from scratch (the bug B-3 fixes).
// No network: the provider is a local deterministic mock.

import { makeAgentRunner } from "../src/agent/subagent.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { sendMessageTool } from "../src/tools/send-message.ts";
import type { ToolContext } from "../src/tools/types.ts";
import type { CompletionEvent, CompletionRequest } from "../src/types/core.ts";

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

function baseCtx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}

// Memory-probe provider: its answer is a function of the conversation it is fed.
//   - 1 user turn (spawn)        → "ANSWER:1"
//   - >1 user turn AND the spawn's assistant turn ("ANSWER:1") present in history
//                                → "REMEMBERED:<userCount>"  (continuation worked)
//   - >1 user turn but history lost → "FORGOT"               (continuation broken)
function memoryProvider(): LLMProvider {
	return {
		type: "deepseek",
		model: "fake",
		async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
			const userCount = req.messages.filter((m) => m.type === "user").length;
			const sawTurn1 = req.messages.some(
				(m) =>
					m.type === "assistant" &&
					typeof m.content === "string" &&
					m.content.includes("ANSWER:1"),
			);
			let text: string;
			if (userCount === 1) text = "ANSWER:1";
			else if (sawTurn1) text = `REMEMBERED:${userCount}`;
			else text = "FORGOT";
			yield { type: "text", content: text };
			yield { type: "done", stopReason: "end_turn" };
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["fake"];
		},
	};
}

async function main(): Promise<void> {
	// ── Layer 1: SendMessage tool contract ────────────────────────────────────
	check(
		"missing agent_id errors",
		Boolean((await sendMessageTool.execute({ prompt: "hi" }, baseCtx())).isError),
	);
	check(
		"missing prompt errors",
		Boolean((await sendMessageTool.execute({ agent_id: "agent_1" }, baseCtx())).isError),
	);
	check(
		"empty/whitespace prompt errors",
		Boolean((await sendMessageTool.execute({ agent_id: "agent_1", prompt: "  " }, baseCtx())).isError),
	);
	{
		const r = await sendMessageTool.execute({ agent_id: "agent_1", prompt: "go" }, baseCtx());
		check(
			"refuses when no continueAgent is available",
			Boolean(r.isError) && r.content.includes("not available"),
		);
	}
	{
		let captured: { agentId?: string; prompt?: string } | undefined;
		const ctx: ToolContext = {
			...baseCtx(),
			continueAgent: async (a) => {
				captured = a;
				return { content: "RESUMED" };
			},
		};
		const r = await sendMessageTool.execute({ agent_id: "agent_7", prompt: "follow up" }, ctx);
		check("delegates and returns the continuation result", !r.isError && r.content === "RESUMED");
		check("maps agent_id -> agentId", captured?.agentId === "agent_7");
		check("forwards the prompt", captured?.prompt === "follow up");
	}
	{
		const ctx: ToolContext = {
			...baseCtx(),
			continueAgent: async () => ({ content: "no such agent", isError: true }),
		};
		const r = await sendMessageTool.execute({ agent_id: "ghost", prompt: "x" }, ctx);
		check("propagates a continuation error result", Boolean(r.isError) && r.content === "no such agent");
	}

	// ── Layer 2: real spawn → continue carries the conversation ───────────────
	const runner = makeAgentRunner({
		provider: memoryProvider(),
		model: "fake",
		maxTokens: 100,
		buildSystemPrompt: async () => "",
		baseRegistry: new ToolRegistry(),
		baseCtx: baseCtx(),
	});

	const spawned = await runner.spawn({ prompt: "first question" });
	check("spawn returns the sub-agent's answer", spawned.content.includes("ANSWER:1"));
	check("spawn assigns an agentId", spawned.agentId === "agent_1");
	check(
		"spawn surfaces the id so the model can resume it",
		spawned.content.includes("agent_1") && spawned.content.includes("SendMessage"),
	);

	const c1 = await runner.continueAgent({ agentId: "agent_1", prompt: "second question" });
	check(
		"continuation REPLAYS the prior conversation (REMEMBERED, not FORGOT)",
		c1.content.includes("REMEMBERED") && !c1.content.includes("FORGOT"),
	);
	check("continuation sees 2 user turns", c1.content === "REMEMBERED:2");

	const c2 = await runner.continueAgent({ agentId: "agent_1", prompt: "third question" });
	check("history ACCUMULATES across continues (3 user turns)", c2.content === "REMEMBERED:3");

	// ── Layer 2: defensive paths ──────────────────────────────────────────────
	{
		const bad = await runner.continueAgent({ agentId: "agent_999", prompt: "x" });
		check(
			"unknown agent id errors and lists the known ones",
			Boolean(bad.isError) && bad.content.includes("agent_1"),
		);
	}
	{
		const empty = await runner.continueAgent({ agentId: "agent_1", prompt: "   " });
		check("empty continuation prompt errors", Boolean(empty.isError));
	}
	{
		// A second spawn gets a fresh id and its OWN isolated conversation.
		const spawned2 = await runner.spawn({ prompt: "other task" });
		check("a second spawn gets a distinct id", spawned2.agentId === "agent_2");
		const otherCont = await runner.continueAgent({ agentId: "agent_2", prompt: "more" });
		check("the second sub-agent has its own history", otherCont.content === "REMEMBERED:2");
	}

	console.error(`\nsmoke-send-message: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-send-message] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
