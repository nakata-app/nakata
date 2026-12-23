import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../hooks/manager.ts";
import { appendMessage, createSession, readSession } from "../session/store.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";
import { compact } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import { compactAndPersist, runQuery } from "./query.ts";

const instruction = "Preserve the unresolved queue ordering test and its file path.";
const messages: ConversationMessage[] = Array.from({ length: 10 }, (_, i) => ({
	type: i % 2 ? "assistant" : "user", content: `Conversation ${i}`,
}));
function fixture() {
	const summaries: string[] = [];
	const provider: LLMProvider = {
		type: "custom", model: "test",
		async *complete() { yield { type: "text", content: "Done." }; yield { type: "done", stopReason: "stop" }; },
		async completeSync(request) { summaries.push(request.messages.at(-1)!.content); return "<summary>Current task preserved.</summary>"; },
		async healthCheck() { return true; }, async listModels() { return ["test"]; },
	};
	const hooks = new HookManager({ settings: {}, cwd: "/fixture", env: {}, sessionId: "test", transcriptPath: "",
		plugins: { async executeHook(event) { return event === "PreCompact" ? [{ custom_instructions: instruction }] : []; } },
	});
	return { provider, summaries, hooks };
}

test("PreCompact custom instructions reach the real query summarizer", async () => {
	const f = fixture();
	for await (const _event of runQuery({ provider: f.provider, model: "test", systemPrompt: "test", messages,
		tools: [], executeTool: async () => ({ content: "unused" }), maxTokens: 100, maxTurns: 1,
		evolution: { enabled: false }, corrections: { enabled: false }, hooks: f.hooks,
		compact: { enabled: true, thresholdTokens: 1, keepRecent: 2 },
	})) { /* consume the production query path */ }
	expect(f.summaries).toHaveLength(1);
	expect(f.summaries[0]).toContain(instruction);
});

test("persisted preflight compaction forwards hook guidance before runQuery", async () => {
	const home = mkdtempSync(join(tmpdir(), "precompact-persist-"));
	try {
		const session = createSession(home, home);
		for (const message of messages) appendMessage(session, message);
		const f = fixture();
		const prior = readSession(session.id, home, home);
		const result = await compactAndPersist(prior, f.provider, "test", session, { thresholdTokens: 1, cwd: home, hooks: f.hooks });
		expect(result.compacted).toBe(true);
		expect(f.summaries[0]).toContain(instruction);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

for (const summarize of [compact, compactAnchored]) {
	test(`${summarize.name} preserves bounded custom compaction context`, async () => {
		const f = fixture();
		await summarize(messages, f.provider, "test", { keepRecent: 2, customInstructions: instruction });
		expect(f.summaries[0]).toContain(instruction);
	});
}

test("later user constraints survive group eviction and repeated lossy summaries", async () => {
	const { fitContextBudget } = await import("./compaction.ts");
	const history: ConversationMessage[] = [
		{ type: "user", content: "Prepare release" },
		{ type: "assistant", content: "a".repeat(4000) },
		{ type: "user", content: "Do not deploy" },
		{ type: "assistant", content: "b".repeat(4000) },
		{ type: "user", content: "Continue" },
		{ type: "assistant", content: "checking" },
		{ type: "assistant", content: "working" },
	];
	const check = (rows: ConversationMessage[]) =>
		expect(rows.filter(m => m.type === "user").map(m => m.content))
			.toEqual(["Prepare release", "Do not deploy", "Continue"]);
	check(fitContextBudget(history, 1000).messages);
	for (const summarize of [compact, compactAnchored]) {
		let rows = history;
		for (let i = 0; i < 2; i++) {
			const result = await summarize(rows, fixture().provider, "test", { keepRecent: 1 });
			rows = Array.isArray(result) ? result : result.messages;
			check(rows);
		}
	}
});

test("budget pressure drops historical date context before actual instructions", async () => {
	const { fitContextBudget } = await import("./compaction.ts");
	const marker = "\n\n[dynamic task context]\n# Current date\n";
	const old = "Keep the migration local. " + "x".repeat(1200) + " Never publish.";
	const latest = "Continue" + marker + "Today is Friday";
	const messages: ConversationMessage[] = [
		{ type: "user", content: old + marker + "z".repeat(8000) },
		{ type: "assistant", content: "OK" }, { type: "user", content: latest },
	];
	const result = fitContextBudget(messages, 1100);
	expect(result.messages.filter(m => m.type === "user").map(m => m.content)).toEqual([old, latest]);
	expect(messages[0].content).toContain("z".repeat(8000));
});
