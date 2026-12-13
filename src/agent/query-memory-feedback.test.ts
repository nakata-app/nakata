import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineEvent } from "./engine.ts";
import { runQuery } from "./query.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { createSession } from "../session/store.ts";

const PREV_URL = process.env.SVELKA_MNEMONICS_URL;
const PREV_WRITEBACK = process.env.SVELKA_MEMORY_WRITEBACK;
const PREV_FEEDBACK = process.env.SVELKA_MEMORY_FEEDBACK;
const PREV_RETRIEVAL_MODE = process.env.SVELKA_MEMORY_RETRIEVAL_MODE;
const PREV_PER_TURN = process.env.SVELKA_MEMORY_PER_TURN;
let originalFetch: typeof fetch;

beforeEach(() => {
	originalFetch = globalThis.fetch;
	process.env.SVELKA_MNEMONICS_URL = "http://127.0.0.1:7810";
	process.env.SVELKA_MEMORY_WRITEBACK = "0";
	process.env.SVELKA_MEMORY_FEEDBACK = "1";
	process.env.SVELKA_MEMORY_PER_TURN = "1";
	delete process.env.SVELKA_MEMORY_RETRIEVAL_MODE;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (PREV_URL === undefined) delete process.env.SVELKA_MNEMONICS_URL;
	else process.env.SVELKA_MNEMONICS_URL = PREV_URL;
	if (PREV_WRITEBACK === undefined) delete process.env.SVELKA_MEMORY_WRITEBACK;
	else process.env.SVELKA_MEMORY_WRITEBACK = PREV_WRITEBACK;
	if (PREV_FEEDBACK === undefined) delete process.env.SVELKA_MEMORY_FEEDBACK;
	else process.env.SVELKA_MEMORY_FEEDBACK = PREV_FEEDBACK;
	if (PREV_RETRIEVAL_MODE === undefined) {
		delete process.env.SVELKA_MEMORY_RETRIEVAL_MODE;
	} else {
		process.env.SVELKA_MEMORY_RETRIEVAL_MODE = PREV_RETRIEVAL_MODE;
	}
	if (PREV_PER_TURN === undefined) delete process.env.SVELKA_MEMORY_PER_TURN;
	else process.env.SVELKA_MEMORY_PER_TURN = PREV_PER_TURN;
});

test("runQuery records outcome feedback for retrieved memories on work turns", async () => {
	const home = mkdtempSync(join(tmpdir(), "query-memory-feedback-"));
	const cwd = join(home, "workspace");
	mkdirSync(cwd);
	const handle = createSession(cwd, home);
	const feedbackBodies: Array<{ ids: number[]; success: boolean }> = [];

	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		if (url.endsWith("/retrieve")) {
			return new Response(JSON.stringify({
				results: [{
					id: 10,
					text: "prior provider timeout lesson",
					created: "2026-09-19 10:00:00",
				}],
			}), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (url.endsWith("/feedback")) {
			feedbackBodies.push(JSON.parse(String(init?.body)));
			return new Response(
				JSON.stringify({ updated: 1, missing: 0 }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		throw new Error(`unexpected memory URL ${url}`);
	}) as typeof fetch;

	let call = 0;
	let sawMemory = false;
	const provider: LLMProvider = {
		type: "openai",
		model: "fixture",
		async *complete(request) {
			sawMemory ||= request.messages.some((m) => typeof m.content === "string" && m.content.includes("prior provider timeout lesson"));
			if (call++ === 0) {
				yield {
					type: "tool_call",
					toolCall: { id: "read-1", name: "Read", input: { path: "x" } },
				} as never;
				yield { type: "done", stopReason: "tool_calls" } as never;
				return;
			}
			yield { type: "text", content: "Verified the requested work." } as never;
			yield { type: "done", stopReason: "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};

	try {
		const events: EngineEvent[] = [];
		for await (const event of runQuery({
			provider,
			model: "fixture",
			systemPrompt: "fixture",
			maxTokens: 100,
			tools: [],
			executeTool: async () => ({ content: "read ok" }),
			messages: [{ type: "user", content: "Inspect provider timeout." }],
			session: { handle, cwd },
			corrections: { enabled: false, userMessage: "Inspect provider timeout.", home },
			evolution: { enabled: false, home, cwd },
			maxTurns: 3,
		})) events.push(event);

		const done = events.findLast((event) => event.type === "done");
		for (let i = 0; i < 20 && feedbackBodies.length === 0; i++) {
			await Bun.sleep(5);
		}
		expect(sawMemory).toBe(true);
		expect(feedbackBodies).toEqual([{
			ids: [10],
			success: done?.outcome === "VERIFIED",
		}]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("memory feedback uses the final demoted outcome when evolution persistence fails", async () => {
	const home = mkdtempSync(join(tmpdir(), "query-memory-feedback-final-"));
	const cwd = join(home, "workspace");
	mkdirSync(cwd);
	const badEvolutionHome = join(home, "not-a-directory");
	writeFileSync(badEvolutionHome, "file");
	const handle = createSession(cwd, home);
	const feedbackBodies: Array<{ ids: number[]; success: boolean }> = [];

	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		if (url.endsWith("/retrieve")) {
			return new Response(JSON.stringify({
				results: [{
					id: 21,
					text: "prior verified memory",
					created: "2026-09-19 10:00:00",
				}],
			}), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (url.endsWith("/feedback")) {
			feedbackBodies.push(JSON.parse(String(init?.body)));
			return new Response(
				JSON.stringify({ updated: 1, missing: 0 }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		throw new Error(`unexpected memory URL ${url}`);
	}) as typeof fetch;

	let call = 0;
	const provider: LLMProvider = {
		type: "openai",
		model: "fixture",
		async *complete() {
			if (call++ === 0) {
				yield {
					type: "tool_call",
					toolCall: { id: "read-2", name: "Read", input: { path: "x" } },
				} as never;
				yield { type: "done", stopReason: "tool_calls" } as never;
				return;
			}
			yield { type: "text", content: "Verified before persistence." } as never;
			yield { type: "done", stopReason: "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};

	try {
		const events: EngineEvent[] = [];
		for await (const event of runQuery({
			provider,
			model: "fixture",
			systemPrompt: "fixture",
			maxTokens: 100,
			tools: [],
			executeTool: async () => ({ content: "read ok" }),
			messages: [{ type: "user", content: "Inspect and verify." }],
			session: { handle, cwd },
			corrections: { enabled: false, userMessage: "Inspect and verify.", home },
			evolution: { enabled: true, home: badEvolutionHome, cwd },
			maxTurns: 3,
		})) events.push(event);

		const done = events.findLast((event) => event.type === "done");
		for (let i = 0; i < 20 && feedbackBodies.length === 0; i++) {
			await Bun.sleep(5);
		}

		expect(done?.outcome).toBe("INCONCLUSIVE");
		expect(done?.completionMessage).toContain(
			"Evolution outcome could not be persisted",
		);
		expect(feedbackBodies).toEqual([]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});