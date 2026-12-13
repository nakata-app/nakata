import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAgentRunner } from "./subagent.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { taskCreateTool } from "../tools/task-create.ts";
import { taskListTool } from "../tools/task-list.ts";
import type { LLMProvider } from "../provider/provider.ts";

test("parallel subagents and separate runners isolate tasks and retain them on continuation", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-subtasks-"));
	const oldHome = process.env.HOME;
	const oldSvelkaHome = process.env.SVELKA_HOME;
	const oldRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	try {
		process.env.HOME = home;
		process.env.SVELKA_HOME = home;
		process.env.SVELKA_RUNTIME_HOME = home;
		const scopes: (string | undefined)[] = [];
		const registry = new ToolRegistry();
		registry.register({
			name: "ProbeTasks", description: "Create and inspect this agent's task list",
			inputSchema: { type: "object", properties: { subject: { type: "string" } } }, readOnly: false,
			async execute(input, ctx) {
				scopes.push(ctx.taskSessionId);
				if (input.subject !== "inspect") await taskCreateTool.execute({ subject: input.subject }, ctx);
				return taskListTool.execute({}, ctx);
			},
		});
		const provider: LLMProvider = {
			type: "deepseek", model: "fake",
			async *complete(request) {
				const last = request.messages.at(-1)!;
				if (last.type === "user") {
					yield { type: "tool_call", toolCall: { id: crypto.randomUUID(), name: "ProbeTasks", input: { subject: last.content } } };
					yield { type: "done", stopReason: "tool_use" };
				} else {
					yield { type: "text", content: last.content };
					yield { type: "done", stopReason: "end_turn" };
				}
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["fake"]; },
		};
		const runner = () => makeAgentRunner({
			provider, model: "fake", maxTokens: 100, maxTurns: 3,
			buildSystemPrompt: async () => "", baseRegistry: registry,
			baseCtx: { cwd: home, env: {}, readFileState: new Map(), taskSessionId: "parent" },
		});
		const first = runner();
		const [a, b] = await Promise.all([first.spawn({ prompt: "task A" }), first.spawn({ prompt: "task B" })]);
		expect(a.isError).not.toBe(true);
		expect(a.content).toContain("task A");
		expect(a.content).not.toContain("task B");
		expect(b.content).toContain("task B");
		expect(b.content).not.toContain("task A");
		const c = await runner().spawn({ prompt: "task C" });
		expect(c.content).not.toContain("task A");
		expect(c.content).not.toContain("task B");
		const resumed = await first.continueAgent({ agentId: a.agentId!, prompt: "inspect" });
		expect(resumed.content).toContain("task A");
		expect(resumed.content).not.toContain("task B");
		expect(scopes.every(Boolean)).toBe(true);
		expect(new Set(scopes.slice(0, 3)).size).toBe(3);
		expect(scopes[3]).toBe(scopes[0]);
		// Internal Agent/Swarm workers must not write durable evolution state.
		expect(existsSync(join(home, ".svelka", "evolution", "events.jsonl"))).toBe(false);
	} finally {
		if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
		if (oldSvelkaHome === undefined) delete process.env.SVELKA_HOME; else process.env.SVELKA_HOME = oldSvelkaHome;
		if (oldRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME; else process.env.SVELKA_RUNTIME_HOME = oldRuntimeHome;
		rmSync(home, { recursive: true, force: true });
	}
});
