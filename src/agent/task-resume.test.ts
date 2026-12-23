import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, readSession } from "../session/store.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { compactAndPersist, runQuery } from "./query.ts";
import { loadTaskState, saveWorkState } from "./workstate.ts";

test("resume after compaction restores only this session, including a corrected decision", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "task-resume-"));
	const previous = process.env.NAKATA_RUNTIME_HOME;
	process.env.NAKATA_RUNTIME_HOME = cwd;
	try {
		const a = createSession(cwd, cwd);
		const b = createSession(cwd, cwd);
		const requests: string[] = [];
		const provider: LLMProvider = {
			type: "custom", model: "test",
			async *complete(req) {
				requests.push(JSON.stringify(req.messages));
				yield { type: "text", content: "OK" };
				yield { type: "done", stopReason: "stop" };
			},
			async completeSync() {
				return "<summary>Short recap</summary>\\n<work_state_json>" + JSON.stringify({
					objective: "Release", importantDetails: ["staging only"],
					workState: { completed: ["lint passed"], active: ["check tests"], blocked: ["build failed"] },
					nextMove: "inspect logs", relevantFiles: ["build.ts"],
				}) + "</work_state_json>";
			},
			async healthCheck() { return true; },
			async listModels() { return []; },
		};
		for (let i = 0; i < 12; i++) appendMessage(a, { type: i % 2 ? "assistant" : "user", content: "Turn " + i });
		const result = await compactAndPersist(readSession(a.id, cwd, cwd), provider, "test", a, { thresholdTokens: 1, cwd });
		expect(result.compacted).toBe(true);
		expect(loadTaskState(cwd, a.id).importantDetails).toEqual(["staging only"]);
		saveWorkState(cwd, { ...loadTaskState(cwd, a.id), importantDetails: ["local only"] }, a.id);
		expect(loadTaskState(cwd, b.id).objective).toBe("");
		saveWorkState(cwd, { ...loadTaskState(cwd, b.id), objective: "unrelated project task", lastReliableAction: "other action" }, b.id);
		const restored = readSession(a.id, cwd, cwd);
		expect(JSON.stringify(restored)).toContain("staging only");
		for (const prior of [[], restored]) {
			for await (const event of runQuery({
				provider, model: "test", systemPrompt: "test", session: { handle: a, cwd },
				tools: [], executeTool: async () => ({ content: "" }), maxTokens: 128,
				evolution: { enabled: false }, corrections: { enabled: false },
				messages: [...prior, { type: "user", content: "Continue the build investigation" }],
			})) if (event.type === "error") throw Error(event.error);
		}
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			for (const value of ["Release", "local only", "lint passed", "check tests", "build failed", "inspect logs"]) {
				expect(request).toContain(value);
			}
			for (const value of ["staging only", "unrelated project task", "other action"]) expect(request).not.toContain(value);
		}
		expect(loadTaskState(cwd, b.id).objective).toBe("unrelated project task");
	} finally {
		if (previous === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = previous;
		rmSync(cwd, { recursive: true, force: true });
	}
});
