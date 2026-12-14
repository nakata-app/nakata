import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery, type QueryOptions } from "./query.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { createAgentSkill, listAgentSkills } from "../skills/store.ts";
import { readEpisodeOutcomes } from "../evolution/store.ts";

function fixture() {
	const home = mkdtempSync(join(tmpdir(), "query-learning-"));
	const cwd = join(home, "workspace");
	mkdirSync(cwd);
	for (const subject of ["auth", "billing"]) {
		createAgentSkill({
			home, name: `verified-workflow-${subject}`,
			description: `${subject} regression evidence`,
			body: `Files changed: src/${subject}/gateway.ts.\n\nRequired checks that passed: bun test ${subject}.`,
			provenance: { episodeId: `old-${subject}`, outcome: "VERIFIED", checks: [`bun test ${subject}`], mutations: [`src/${subject}/gateway.ts`] },
		});
	}
	return { home, cwd, close: () => rmSync(home, { recursive: true, force: true }) };
}

function provider(complete: LLMProvider["complete"]): LLMProvider {
	return { type: "openai", model: "test", complete,
		completeSync: async () => { throw new Error("unexpected summary/model request"); },
		healthCheck: async () => true, listModels: async () => ["test"],
	};
}

function options(f: ReturnType<typeof fixture>, p: LLMProvider, signal?: AbortSignal): QueryOptions {
	return {
		provider: p, model: "test", systemPrompt: "Test agent.", maxTokens: 100,
		messages: [{ type: "user", content: "Explain auth regression." }],
		tools: [{ name: "Bash", description: "test runner", parametersJsonSchema: { type: "object", properties: { command: { type: "string" } } } }],
		executeTool: async () => ({ content: "auth regression failed", isError: true }),
		evolution: { enabled: true, cwd: f.cwd, home: f.home },
		corrections: { enabled: false }, compact: { enabled: false }, maxTurns: 3, signal,
	};
}

function selected(f: ReturnType<typeof fixture>) {
	return listAgentSkills(f.home).find(skill => skill.name === "verified-workflow-auth")!;
}

async function* failedCheck(): AsyncGenerator<CompletionEvent> {
	yield { type: "tool_call", toolCall: { id: "auth-check", name: "Bash", input: { command: "bun test auth" } } };
	yield { type: "done", stopReason: "tool_calls" };
}

test("runQuery sends relevant skill once; conversational done earns no success", async () => {
	const f = fixture();
	const requests: CompletionRequest[] = [];
	const p = provider(async function* (request) {
		requests.push(request);
		yield { type: "text", content: "Auth regression describes a failed authentication check." };
		yield { type: "done", stopReason: "stop" };
	});
	try {
		const events = [];
		for await (const event of runQuery(options(f, p))) events.push(event);
		expect(events.at(-1)?.type).toBe("done");
		expect(requests).toHaveLength(1);
		const delivered = [
			requests[0]!.systemPrompt,
			...requests[0]!.messages.flatMap((message) => (message.type === "user" ? [message.content] : [])),
		].join("\n");
		expect(delivered).toContain("verified-workflow-auth");
		expect(delivered).not.toContain("verified-workflow-billing");
		expect(selected(f)).toMatchObject({ injectionCount: 1, useCount: 0, successCount: 0, failureCount: 0 });
		expect(readEpisodeOutcomes({ home: f.home })).toHaveLength(1);
	} finally { f.close(); }
});

test("runQuery failed check then provider error attributes once across error and finally", async () => {
	const f = fixture();
	let calls = 0;
	const p = provider(async function* () {
		if (calls++ === 0) { yield* failedCheck(); return; }
		yield { type: "error", error: "auth provider failed", retryable: false, status: 400 };
	});
	try {
		let terminal = "";
		for await (const event of runQuery(options(f, p))) {
			if (event.type === "error") { terminal = event.type; break; }
		}
		expect(terminal).toBe("error");
		expect(calls).toBe(2);
		expect(selected(f)).toMatchObject({ injectionCount: 1, useCount: 1, successCount: 0, failureCount: 1 });
		const episodes = readEpisodeOutcomes({ home: f.home });
		expect(episodes).toHaveLength(1);
		expect(episodes[0]!.checks).toEqual([expect.objectContaining({ name: "bun test auth", status: "failed" })]);
	} finally { f.close(); }
});

for (const abort of [false, true]) {
	test(`runQuery early return records one episode; cancellation earns no failure (abort=${abort})`, async () => {
		const f = fixture();
		const ac = new AbortController();
		let calls = 0;
		const p = provider(async function* () { calls++; yield* failedCheck(); });
		try {
			for await (const event of runQuery(options(f, p, ac.signal))) {
				if (event.type === "tool_result") {
					if (abort) ac.abort();
					break;
				}
			}
			expect(calls).toBe(1);
			expect(selected(f)).toMatchObject({ injectionCount: 1, useCount: 0, successCount: 0, failureCount: 0 });
			const episodes = readEpisodeOutcomes({ home: f.home });
			expect(episodes).toHaveLength(1);
			expect(episodes[0]!.outcome).toBe(abort ? "BLOCKED" : "INCONCLUSIVE");
		} finally { f.close(); }
	});
}

test("runQuery returned before provider request does not record exposure", async () => {
	const f = fixture();
	let calls = 0;
	const p = provider(async function* () { calls++; yield { type: "done", stopReason: "stop" }; });
	try {
		const query = runQuery(options(f, p));
		expect((await query.next()).value?.type).toBe("turn_started");
		await query.return(undefined);
		expect(calls).toBe(0);
		expect(selected(f)).toMatchObject({ injectionCount: 0, useCount: 0, successCount: 0, failureCount: 0 });
		expect(readEpisodeOutcomes({ home: f.home })).toHaveLength(1);
	} finally { f.close(); }
});

test("runQuery with evolution disabled neither injects nor attributes learning", async () => {
	const f = fixture();
	let sentPrompt = "";
	const p = provider(async function* (request) {
		sentPrompt = request.systemPrompt;
		yield { type: "text", content: "Auth regression is an authentication check." };
		yield { type: "done", stopReason: "stop" };
	});
	try {
		const input = options(f, p);
		input.evolution = { ...input.evolution, enabled: false };
		for await (const _event of runQuery(input)) { /* drain the real query */ }
		expect(sentPrompt).not.toContain("verified-workflow-auth");
		expect(selected(f)).toMatchObject({ injectionCount: 0, useCount: 0, successCount: 0, failureCount: 0 });
		expect(readEpisodeOutcomes({ home: f.home })).toHaveLength(0);
	} finally { f.close(); }
});
