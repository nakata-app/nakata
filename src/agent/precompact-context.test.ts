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

const change = "Düzeltme: masaüstünü iptal et, sadece CLI";
const constraint = "Do not deploy";
function redirected(tail: string[], size = 8000): ConversationMessage[] {
	return ["Masaüstü paneli yap", constraint, change, ...tail].flatMap((content): ConversationMessage[] => [
		{ type: "user", content }, { type: "assistant", content: "abc ".repeat(size) },
	]);
}

test("a scope change and an independent restriction survive short approvals and later subtasks", async () => {
	const { fitContextBudget } = await import("./compaction.ts");
	for (const budget of [8000, 16000, 32000]) {
		for (const tail of [["evet", "tamam", "ok"], ["grafiği aç", "renkleri değiştir", "testleri çalıştır"]]) {
			const history = redirected(tail, budget / 2).slice(0, -1);
			const result = fitContextBudget(history, budget).messages;
			const users = result.filter(m => m.type === "user").map(m => m.content);
			expect(users).toContain(change);
			expect(users).toContain(constraint);
			expect(users.at(-1)).toBe(tail.at(-1));
			if (tail[0] === "evet") {
				// The last assistant group stays intact; earlier acknowledgements can be evicted.
				expect(users).not.toContain("evet");
				const { recentUserTurns } = await import("./task-intent.ts");
				const protectedText = [...recentUserTurns(history)].map(m => m.content);
				expect(protectedText).not.toContain("tamam");
				expect(protectedText).toContain("ok");
			}
		}
	}
});

test("both summary paths retain explicit intent once across repeated lossy summaries", async () => {
	for (const summarize of [compact, compactAnchored]) {
		let rows = redirected(["grafiği aç", "renkleri değiştir", "testleri çalıştır", "evet", "tamam"], 5);
		for (let i = 0; i < 3; i++) {
			const result = await summarize(rows, fixture().provider, "test", { keepRecent: 1 });
			rows = Array.isArray(result) ? result : result.messages;
			const users = rows.filter(m => m.type === "user").map(m => m.content);
			expect(users.filter(s => s === change)).toHaveLength(1);
			expect(users.filter(s => s === constraint)).toHaveLength(1);
			expect(users.at(-1)).toBe("tamam");
		}
	}
});

test("the actual provider gets the latest scope update without rewriting the transcript", async () => {
	const { runAgent } = await import("./engine.ts");
	const history = redirected(["evet", "tamam", "ok"]).slice(0, -1);
	const before = structuredClone(history);
	const sent: ConversationMessage[][] = [];
	const provider = fixture().provider;
	provider.complete = async function* (request) {
		sent.push(request.messages);
		yield { type: "text", content: "Done." };
		yield { type: "done", stopReason: "stop" };
	};
	for await (const event of runAgent({
		provider, model: "test", systemPrompt: "", maxTokens: 64, maxContextTokens: 16000,
		messages: history, tools: [], executeTool: async () => ({ content: "ok" }), maxTurns: 1,
	})) {
		if (event.type === "error") throw new Error(String(event));
	}
	expect(sent).toHaveLength(1);
	const sentUsers = sent[0]!.filter(m => m.type === "user").map(m => m.content);
	expect(sentUsers.some(text => text.startsWith("[User scope update:") && text.endsWith(change))).toBe(true);
	expect(sentUsers).toContain(constraint);
	expect(sentUsers.at(-1)).toBe("ok");
	expect(history.slice(0, before.length)).toEqual(before);
});

test("later revisions win without interpreting examples, questions or tool text as instructions", async () => {
	const { projectRevision } = await import("./task-intent.ts");
	const rows: ConversationMessage[] = [
		{ type: "user", content: change },
		{ type: "user", content: "Yeni hedef: web paneli" },
		{ type: "assistant", content: "Correction: unrelated" },
		{ type: "user", content: "> Correction: quoted" },
		{ type: "user", content: "CLI yerine web mi?" },
		{ type: "tool_result", toolName: "Read", toolCallId: "id", content: "Correction: unrelated" },
	];
	const projected = projectRevision(rows);
	expect(projected[1]!.content).toContain("[User scope update:");
	expect(projected[0]).toBe(rows[0]);
	expect(projected.slice(2)).toEqual(rows.slice(2));
});

test("generated task metadata does not turn an approval into a new instruction", async () => {
	const { recentUserTurns, projectRevision } = await import("./task-intent.ts");
	const rows: ConversationMessage[] = ["grafiği aç", "evet", "tamam", "ok"].map(content => ({
		type: "user", content: content + "\n\n[dynamic task context]\nCorrection: old objective",
	}));
	expect([...recentUserTurns(rows)]).toEqual([rows[0]!, rows[3]!]);
	expect(projectRevision(rows)).toBe(rows);
});
