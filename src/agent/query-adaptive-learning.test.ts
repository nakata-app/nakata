import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery, type QueryOptions } from "./query.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { createSession } from "../session/store.ts";
import { readCorrectionState } from "../corrections/store.ts";
import { setAdaptiveLearningEnabled } from "../corrections/adaptive-settings.ts";

function fixture() {
	const home = mkdtempSync(join(tmpdir(), "query-adaptive-"));
	const cwd = join(home, "workspace");
	mkdirSync(cwd);
	const handle = createSession(cwd, home);
	return { home, cwd, handle, close: () => rmSync(home, { recursive: true, force: true }) };
}

function options(
	f: ReturnType<typeof fixture>,
	provider: LLMProvider,
	userMessage: string,
): QueryOptions {
	return {
		provider,
		model: "test-model",
		systemPrompt: "Test agent.",
		maxTokens: 128,
		tools: [],
		executeTool: async () => ({ content: "unused" }),
		messages: [{ type: "user", content: "GENERATED TASK CONTEXT that must never become adaptive evidence." }],
		session: { handle: f.handle, cwd: f.cwd },
		corrections: { enabled: false, userMessage, home: f.home },
		evolution: { enabled: false, home: f.home, cwd: f.cwd },
		compact: { enabled: false },
		maxTurns: 1,
	};
}

async function waitForCandidate(home: string): Promise<void> {
	for (let attempt = 0; attempt < 40; attempt++) {
		if (readCorrectionState({ home }).candidates.length > 0) return;
		await Bun.sleep(5);
	}
	throw new Error("adaptive learner did not persist a candidate");
}

test("runQuery learns only caller-supplied original user text after done", async () => {
	const f = fixture();
	const original = "Always verify completion claims with evidence before saying the work is done.";
	let learnedInput = "";
	let syncCalls = 0;
	const provider: LLMProvider = {
		type: "openai",
		model: "test-model",
		async *complete() {
			yield { type: "text", content: "Done." };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync(request) {
			syncCalls++;
			learnedInput = request.messages[0]?.content ?? "";
			return JSON.stringify([{
				statement: "Prefer verification before completion claims",
				category: "verification",
				scope: "personal",
				confidence: 0.9,
				source: "live_conversation",
				references: [{ source: "live_conversation", ref: "current-turn" }],
				supportingEvidence: ["user explicitly requested verification"],
				conflictingEvidence: [],
				observedAt: Date.now(),
				learnerVersion: "1",
				schemaVersion: 1,
			}]);
		},
		async healthCheck() { return true; },
		async listModels() { return ["test-model"]; },
	};
	try {
		let terminal = "";
		for await (const event of runQuery(options(f, provider, original))) terminal = event.type;
		expect(terminal).toBe("done");
		await waitForCandidate(f.home);
		expect(syncCalls).toBe(1);
		expect(learnedInput).toBe(original);
		expect(learnedInput).not.toContain("GENERATED TASK CONTEXT");
		const state = readCorrectionState({ home: f.home });
		expect(state.candidates).toHaveLength(1);
		expect(state.candidates[0]?.status).toBe("candidate");
		const evidence = Object.values(state.evidenceIndex)[0]?.evidence;
		expect(evidence?.source).toBe("adaptive_inference");
		expect(evidence?.verified).toBe(false);
	} finally { f.close(); }
});

test("runQuery adaptive-off path makes no learner provider call", async () => {
	const f = fixture();
	setAdaptiveLearningEnabled(false, f.home);
	let syncCalls = 0;
	const provider: LLMProvider = {
		type: "openai",
		model: "test-model",
		async *complete() { yield { type: "done", stopReason: "stop" }; },
		async completeSync() { syncCalls++; return "[]"; },
		async healthCheck() { return true; },
		async listModels() { return ["test-model"]; },
	};
	try {
		for await (const _event of runQuery(options(f, provider, "Always preserve this durable verification preference across future tasks."))) { /* drain */ }
		await Bun.sleep(20);
		expect(syncCalls).toBe(0);
		expect(readCorrectionState({ home: f.home }).candidates).toHaveLength(0);
	} finally { f.close(); }
});

test("runQuery error terminal does not trigger adaptive learner", async () => {
	const f = fixture();
	let syncCalls = 0;
	const provider: LLMProvider = {
		type: "openai",
		model: "test-model",
		async *complete() { yield { type: "error", error: "provider failed", retryable: false, status: 400 }; },
		async completeSync() { syncCalls++; return "[]"; },
		async healthCheck() { return true; },
		async listModels() { return ["test-model"]; },
	};
	try {
		let terminal = "";
		for await (const event of runQuery(options(f, provider, "Always preserve this durable verification preference across future tasks."))) terminal = event.type;
		expect(terminal).toBe("error");
		await Bun.sleep(20);
		expect(syncCalls).toBe(0);
	} finally { f.close(); }
});
