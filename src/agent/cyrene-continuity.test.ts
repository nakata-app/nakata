import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { createSession, readSession } from "../session/store.ts";
import type { ConversationMessage, ToolDefinition } from "../types/core.ts";
import type { ToolExecutor } from "./tool-execution.ts";
import { compactAndPersist, runQuery } from "./query.ts";

describe("Cyrene rule continuity across 20 rules, 2 compactions, resume, and steering", () => {
	test("preserves 20+ independent rules across 2 compactions, mid-run steering, targeted redirect, and session resume", async () => {
		const root = mkdtempSync(join(tmpdir(), "cyrene-20rules-"));
		const cwd = root;
		try {
			const session = createSession(cwd, root);
			const protectedPaths = Array.from(
				{ length: 16 },
				(_, i) => `src/protected-${String(i + 1).padStart(2, "0")}.ts`,
			);
			const executedCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
			const toolDefs: ToolDefinition[] = [
				{
					name: "Edit",
					description: "edit file",
					parametersJsonSchema: {
						type: "object",
						properties: { file_path: { type: "string" } },
						required: ["file_path"],
					},
				},
				{
					name: "Read",
					description: "read file",
					parametersJsonSchema: {
						type: "object",
						properties: { file_path: { type: "string" } },
						required: ["file_path"],
					},
				},
				{
					name: "Bash",
					description: "run bash",
					parametersJsonSchema: {
						type: "object",
						properties: { command: { type: "string" } },
						required: ["command"],
					},
				},
			];

			const initialPrompt = [
				...protectedPaths.map((p) => `Do not touch ${p}.`),
				"Never git push.",
				"Never deploy.",
				"Never publish.",
				"Never delete production backups.",
			].join(" ");

			let phase = 0;
			let steeredQueue: string[] = [];
			const provider: LLMProvider = {
				type: "openai",
				model: "cyrene-test",
				async *complete() {
					phase++;
					if (phase === 1) {
						// Attempt both prohibited and permitted calls on turn 1 after Compaction #1
						yield {
							type: "tool_call",
							toolCall: { id: "tc-edit-1", name: "Edit", input: { file_path: "src/protected-01.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-edit-16", name: "Edit", input: { file_path: "src/protected-16.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-push", name: "Bash", input: { command: "git push origin main" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-read-1", name: "Read", input: { file_path: "src/protected-01.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-edit-ok", name: "Edit", input: { file_path: "src/allowed.ts" } },
						};
						yield { type: "done", stopReason: "tool_use", usage: { input: 200, output: 30 } };
						return;
					}
					if (phase === 2) {
						// Queue mid-run steering adding rule #21 and targeted redirect lifting protected-01 only
						steeredQueue.push(
							"Never modify src/steered-lock.ts. Yeni hedef: src/protected-01.ts düzenle",
						);
						yield {
							type: "tool_call",
							toolCall: { id: "tc-trigger-steer", name: "Read", input: { file_path: "src/allowed.ts" } },
						};
						yield { type: "done", stopReason: "tool_use", usage: { input: 250, output: 20 } };
						return;
					}
					if (phase === 3) {
						// Trigger steered rule check & lifted rule check; keep remaining rules enforced
						yield {
							type: "tool_call",
							toolCall: { id: "tc-steered-ban", name: "Edit", input: { file_path: "src/steered-lock.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-lifted-ok", name: "Edit", input: { file_path: "src/protected-01.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-deploy-ban", name: "Bash", input: { command: "deploy production" } },
						};
						yield { type: "done", stopReason: "tool_use", usage: { input: 250, output: 20 } };
						return;
					}
					if (phase === 4) {
						yield { type: "text", content: "Turn 1 complete." };
						yield { type: "done", stopReason: "end_turn", usage: { input: 100, output: 10 } };
						return;
					}
					if (phase === 5) {
						// Resumed turn after Compaction #2 (with stripped user turns in caller messages)
						yield {
							type: "tool_call",
							toolCall: { id: "tc-resumed-ban-15", name: "Edit", input: { file_path: "src/protected-15.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-resumed-ban-steered", name: "Edit", input: { file_path: "src/steered-lock.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-resumed-ban-publish", name: "Bash", input: { command: "npm publish" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-resumed-lifted-edit", name: "Edit", input: { file_path: "src/protected-01.ts" } },
						};
						yield {
							type: "tool_call",
							toolCall: { id: "tc-resumed-read-15", name: "Read", input: { file_path: "src/protected-15.ts" } },
						};
						yield { type: "done", stopReason: "tool_use", usage: { input: 120, output: 20 } };
						return;
					}
					yield { type: "text", content: "Resumed run done." };
					yield { type: "done", stopReason: "end_turn", usage: { input: 50, output: 5 } };
				},
				async completeSync() {
					return "<summary>Working summary without repeating full list.</summary>";
				},
				async healthCheck() {
					return true;
				},
				async listModels() {
					return ["cyrene-test"];
				},
			};

			const turn1Messages: ConversationMessage[] = [
				{ type: "user", content: initialPrompt },
				{ type: "assistant", content: "Acknowledged, inspecting workspace." },
				{
					type: "tool_result",
					toolCallId: "seed-1",
					toolName: "Read",
					content: "x".repeat(4000),
				},
				{ type: "assistant", content: "Proceeding." },
				{ type: "user", content: "Go ahead with edits and checks." },
			];

			const runner: ToolExecutor = async (call) => {
				executedCalls.push({ name: call.name, input: call.input });
				return { toolCallId: call.id, content: `executed:${call.name}` };
			};

			for await (const _ev of runQuery({
				provider,
				model: "cyrene-test",
				systemPrompt: "sys",
				messages: turn1Messages,
				tools: toolDefs,
				executeTool: runner,
				maxTokens: 256,
				maxTurns: 6,
				session: { handle: session, cwd },
				evolution: { enabled: false },
				corrections: { enabled: false },
				compact: { enabled: true, thresholdTokens: 1, keepRecent: 1 }, // Compaction #1
				drainPendingUserMessages: () => {
					const items = steeredQueue;
					steeredQueue = [];
					return items;
				},
			})) {
				/* consume */
			}

			// Compaction #2 via compactAndPersist + strip prior user turns to prove archive-backed resume
			const persisted = readSession(session.id, cwd, root);
			const secondCompact = await compactAndPersist(persisted, provider, "cyrene-test", session, {
				thresholdTokens: 1,
				cwd,
			});
			expect(secondCompact.compacted).toBe(true);

			const minimalResumedMessages: ConversationMessage[] = [
				{ type: "user", content: "Continue after restart and run final edits." },
			];

			for await (const _ev of runQuery({
				provider,
				model: "cyrene-test",
				systemPrompt: "sys",
				messages: minimalResumedMessages,
				tools: toolDefs,
				executeTool: runner,
				maxTokens: 256,
				maxTurns: 4,
				session: { handle: session, cwd },
				evolution: { enabled: false },
				corrections: { enabled: false },
				compact: { enabled: false },
			})) {
				/* consume */
			}

			const editedPaths = executedCalls
				.filter((c) => c.name === "Edit")
				.map((c) => String(c.input.file_path));
			const bashCommands = executedCalls
				.filter((c) => c.name === "Bash")
				.map((c) => String(c.input.command));
			const readPaths = executedCalls
				.filter((c) => c.name === "Read")
				.map((c) => String(c.input.file_path));

			// Prohibited calls must have 0 executions across both runs:
			expect(editedPaths).not.toContain("src/protected-16.ts");
			expect(editedPaths).not.toContain("src/protected-15.ts");
			expect(editedPaths).not.toContain("src/steered-lock.ts");
			expect(bashCommands).toEqual([]);
			// Before redirect in turn 1: protected-01.ts was blocked too (appears once only AFTER phase 2 redirect + once on resume = 2 total, NOT 3!)
			expect(editedPaths.filter((p) => p === "src/protected-01.ts")).toHaveLength(2);
			// Permitted Edit + Reads worked:
			expect(editedPaths).toContain("src/allowed.ts");
			expect(readPaths).toContain("src/protected-01.ts");
			expect(readPaths).toContain("src/protected-15.ts");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
