import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import { isConversationalEvidence } from "../evolution/completion-gate.ts";
import { createAgentLesson, listAgentLessons } from "../harness/auto-lesson.ts";
import type { EngineEvent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";

function fixture(): { cwd: string; home: string } {
	const cwd = mkdtempSync(join(tmpdir(), "query-conversation-"));
	const home = mkdtempSync(join(tmpdir(), "query-conversation-home-"));
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
	execFileSync("git", ["config", "user.name", "Test"], { cwd });
	writeFileSync(join(cwd, "fixture.txt"), "fixture\n");
	execFileSync("git", ["add", "fixture.txt"], { cwd });
	execFileSync("git", ["commit", "-qm", "fixture"], { cwd });
	return { cwd, home };
}

function readOnlyProvider(): LLMProvider {
	let call = 0;
	return {
		type: "openai",
		model: "fixture",
		async *complete() {
			if (call++ === 0) {
				yield {
					type: "tool_call",
					toolCall: {
						id: "wire-inbox",
						name: "mcp__wire__wire_inbox",
						input: {},
					},
				} as never;
				yield { type: "done", stopReason: "tool_calls" } as never;
				return;
			}
			yield { type: "text", content: "Gelen kutusu temiz." } as never;
			yield { type: "done", stopReason: "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
}

function mutationProvider(): LLMProvider {
	let call = 0;
	return {
		type: "openai",
		model: "fixture",
		async *complete() {
			if (call++ === 0) {
				yield {
					type: "tool_call",
					toolCall: {
						id: "edit-fixture",
						name: "Edit",
						input: { path: "fixture.txt" },
					},
				} as never;
				yield { type: "done", stopReason: "tool_calls" } as never;
				return;
			}
			yield { type: "text", content: "Dosyayı güncelledim." } as never;
			yield { type: "done", stopReason: "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
}

describe("conversational completion evidence", () => {
	test("read-only tool use is not conversational (tool ran → work, not chat)", async () => {
		const { cwd, home } = fixture();
		try {
			createAgentLesson({
				home,
				name: "wire-read-do",
				kind: "do",
				description: "A previous wire read",
				body: "Only score actual workspace work.",
				provenance: {
					episodeId: "previous",
					outcome: "VERIFIED",
					checks: [],
					failedTools: [],
				},
				tags: ["tool:mcp__wire__wire_inbox"],
			});

			const events: EngineEvent[] = [];
			for await (const event of runQuery({
				provider: readOnlyProvider(),
				model: "fixture",
				systemPrompt: "fixture",
				maxTokens: 100,
				tools: [],
				executeTool: async () => ({ content: "no queued messages" }),
				messages: [{ type: "user", content: "Gelen kutusuna bak." }],
				evolution: { enabled: true, cwd, home },
			})) events.push(event);

			const done = events.findLast((event) => event.type === "done");
			expect(done?.completionEvidence).toBeDefined();
			// A tool actually ran (wire_inbox), so this is work — not small talk.
			// It must never finalize as a conversational VERIFIED (the half-finish
			// bug), so it is deliberately not conversational.
			expect(isConversationalEvidence(done!.completionEvidence!)).toBe(false);
			expect(done?.completionMessage ?? "").not.toContain("Scored");
			// Creating a past lesson is not evidence that this query used it.
			expect(listAgentLessons(home).find((lesson) => lesson.name === "wire-read-do"))
				.toMatchObject({ useCount: 0, successCount: 0, failureCount: 0, injectionCount: 0 });
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("workspace mutation remains receipt-worthy", async () => {
		const { cwd, home } = fixture();
		try {
			const events: EngineEvent[] = [];
			for await (const event of runQuery({
				provider: mutationProvider(),
				model: "fixture",
				systemPrompt: "fixture",
				maxTokens: 100,
				tools: [],
				executeTool: async () => {
					writeFileSync(join(cwd, "fixture.txt"), "changed\n");
					return { content: "updated" };
				},
				messages: [{ type: "user", content: "Dosyayı güncelle." }],
				evolution: { enabled: true, cwd, home },
			})) events.push(event);

			const done = events.findLast((event) => event.type === "done");
			expect(done?.completionEvidence?.mutations).toHaveLength(1);
			expect(isConversationalEvidence(done!.completionEvidence!)).toBe(false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});
});
