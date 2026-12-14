#!/usr/bin/env bun
// Smoke test: runQuery's session-persistence ORDERING through a tool-using turn.
// This is the Fire-2 area (a tool_result was once written BEFORE the assistant
// message that produced its tool_call, corrupting JSONL replay). It is fixed in
// the orchestrator but was only unit-tested at the store level, not through a
// real query. Hermetic: a mock provider drives one tool turn then a text turn.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "../src/agent/query.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { createSession } from "../src/session/store.ts";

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

// Mock provider: turn 1 emits a tool_call, turn 2 emits a final text answer.
function mockProvider(): LLMProvider {
	let n = 0;
	return {
		type: "openai",
		model: "test",
		async *complete() {
			n++;
			if (n === 1) {
				yield { type: "tool_call", toolCall: { id: "t1", name: "Read", input: { file_path: "x" } } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "final answer" };
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["test"];
		},
	} as unknown as LLMProvider;
}

async function main(): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "svelka-sohome-"));
	const cwd = mkdtempSync(join(tmpdir(), "svelka-socwd-"));
	try {
		const handle = createSession(cwd, home);
		// drive the query to completion
		for await (const _ of runQuery({
			provider: mockProvider(),
			systemPrompt: "",
			model: "test",
			maxTokens: 100,
			tools: [{ name: "Read", description: "d", parametersJsonSchema: { type: "object" } }],
			executeTool: async (call) => ({ content: `TOOLRAN:${call.id}` }),
			messages: [{ type: "user", content: "go" }],
			session: { handle, cwd },
			maxTurns: 5,
		})) {
			// consume
		}

		const msgs = readFileSync(handle.path, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as { type: string; content?: string; toolCalls?: unknown[]; toolCallId?: string });

		const asstWithCallsIdx = msgs.findIndex((m) => m.type === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0);
		const toolResultIdx = msgs.findIndex((m) => m.type === "tool_result");

		check("user message persisted first", msgs[0]?.type === "user");
		check("assistant message with toolCalls is persisted", asstWithCallsIdx !== -1);
		check("tool_result is persisted", toolResultIdx !== -1);
		check(
			"FIRE-2: assistant(with toolCalls) precedes its tool_result (valid replay order)",
			asstWithCallsIdx !== -1 && toolResultIdx !== -1 && asstWithCallsIdx < toolResultIdx,
		);
		check("tool_result references the call id", msgs[toolResultIdx]?.toolCallId === "t1");
		check("tool_result carries the executor output", msgs[toolResultIdx]?.content?.includes("TOOLRAN:t1") === true);
		check("exactly one assistant-with-toolCalls (no double persist)", msgs.filter((m) => m.type === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0).length === 1);
		check("final assistant text answer persisted last", msgs[msgs.length - 1]?.type === "assistant" && msgs[msgs.length - 1]?.content === "final answer");
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
	console.error(`\nsmoke-session-order: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
