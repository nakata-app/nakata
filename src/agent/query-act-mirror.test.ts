// M2 integration harness: prove the Act mirror wraps a REAL runQuery execution
// as a passive durable mirror — one Act per query, sessionId match, cursor
// advance, terminal state on disk (reopened from a fresh store, not in-memory),
// no duplicate Act across multiple engine events, failure coherence, and clean
// backward-compat when there is no session.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import { ActStore } from "../act/store.ts";
import { createSession, readSession } from "../session/jsonl-store.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

// Minimal stub provider: streams some text then stops with no tool call, so the
// engine reaches a natural terminal (INCONCLUSIVE — no completion gate wired
// here, which is exactly today's behavior for a plain turn).
function stubProvider(events: CompletionEvent[]): LLMProvider {
	return {
		type: "openai" as never,
		model: "stub",
		async *complete() {
			for (const e of events) yield e;
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["stub"];
		},
	} as unknown as LLMProvider;
}

function homeAndCwd() {
	const home = mkdtempSync(join(tmpdir(), "act-q-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "act-q-cwd-"));
	return { home, cwd };
}

// Find the single Act dir for a session by scanning the acts/ tree.
function findActId(home: string, cwd: string): string[] {
	const { readdirSync } = require("node:fs") as typeof import("node:fs");
	const { createHash } = require("node:crypto") as typeof import("node:crypto");
	const key = createHash("sha256").update(cwd).digest("base64url").slice(0, 32);
	const actsDir = join(home, ".svelka", "projects", key, "acts");
	try {
		return readdirSync(actsDir);
	} catch {
		return [];
	}
}

async function drain(gen: AsyncGenerator<unknown>): Promise<void> {
	for await (const _ of gen) {
		void _;
	}
}

const baseOpts = (provider: LLMProvider, session: { cwd: string; handle: { id: string; path: string } }, home: string) => ({
	provider,
	model: "stub",
	systemPrompt: "sys",
	maxTokens: 256,
	tools: [],
	executeTool: async () => ({ content: "" }),
	messages: [{ type: "user" as const, content: "fix the auth bug" }],
	session,
	evolution: { enabled: false as const, home },
});

describe("M2 Act mirror over real runQuery", () => {
	test("partial output survives a transport error without a verified Act", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const p = stubProvider([]);
		p.complete = async function* () { yield { type: "text", content: "Partial explanation." }; throw new Error("transport_broke"); };
		await drain(runQuery(baseOpts(p, { cwd, handle }, home)));
		const history = readSession(handle.id, cwd, home);
		expect(history.some(m => m.type === "assistant" && m.content === "Partial explanation.")).toBe(true);
		const act = new ActStore(cwd, home).reopen(findActId(home, cwd)[0]!);
		expect(act.status).toBe("failed");
	});
	test("stream chunk count does not amplify durable Act writes", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const events: CompletionEvent[] = Array.from({ length: 512 }, () => ({ type: "text", content: "x" }));
		events.push({ type: "done", stopReason: "stop" });
		await drain(runQuery(baseOpts(stubProvider(events), { cwd, handle }, home)));
		const ids = findActId(home, cwd);
		expect(ids).toHaveLength(1);
		const act = new ActStore(cwd, home).reopen(ids[0]!);
		expect(act.status).toBe("verified");
		expect(act.cursor).toBeLessThan(20);
	});
	test("successful query → exactly one terminal Act, sessionId match, cursor advances, on disk", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const provider = stubProvider([
			{ type: "text", content: "Looking into it." },
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		await drain(
			runQuery(baseOpts(provider, { cwd, handle }, home)) as AsyncGenerator<unknown>,
		);

		const ids = findActId(home, cwd);
		expect(ids.length).toBe(1); // EXACTLY ONE Act

		// Reopen from a FRESH store (disk, not in-memory).
		const act = new ActStore(cwd, home).reopen(ids[0]!);
		expect(act.sessionId).toBe(handle.id); // sessionId matches the real session
		// Goal corresponds to the real executed query (runQuery may augment it with
		// learned preferences before execution — the Act captures the effective goal).
		expect(act.inputs.goal).toContain("fix the auth bug");
		expect(act.cursor).toBeGreaterThan(1); // open + >=1 recorded event
		expect(["failed", "verified", "cancelled"]).toContain(act.status); // terminal
	});

	test("tool operations are durably mirrored and recoverable from the same Act", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		let round = 0;
		const provider = stubProvider([]);
		provider.complete = async function* () {
			round++;
			if (round === 1) {
				yield { type: "tool_call", toolCall: { id: "call-1", name: "Read", input: {} } };
				yield { type: "done", stopReason: "tool_calls" };
				return;
			}
			yield { type: "text", content: "Read complete." };
			yield { type: "done", stopReason: "stop", outcome: "VERIFIED" } as CompletionEvent;
		};
		const toolNames = [{ name: "Read", description: "read", parametersJsonSchema: {} }];
		await drain(runQuery({
			...baseOpts(provider, { cwd, handle }, home),
			tools: toolNames,
			executeTool: async () => ({ content: "file contents" }),
		}) as AsyncGenerator<unknown>);
		const id = findActId(home, cwd)[0]!;
		const store = new ActStore(cwd, home);
		const packets = store.events(id)
			.filter((event) => event.type === "record")
			.map((event) => event.payload as Record<string, unknown>)
			.filter((payload) => payload.type === "tool_operation")
			.map((payload) => (payload.operation as Record<string, unknown>).status);
		expect(packets).toEqual(["running", "completed"]);
	});

	test("multiple engine events → still exactly one Act (no duplicate)", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const provider = stubProvider([
			{ type: "text", content: "one" },
			{ type: "thinking", content: "hmm" },
			{ type: "text", content: "two" },
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		await drain(runQuery(baseOpts(provider, { cwd, handle }, home)) as AsyncGenerator<unknown>);
		expect(findActId(home, cwd).length).toBe(1);
	});

	test("no session → no Act created (backward compatible)", async () => {
		const { home, cwd } = homeAndCwd();
		const provider = stubProvider([
			{ type: "text", content: "hi" },
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		const opts = {
			provider,
			model: "stub",
			systemPrompt: "sys",
			maxTokens: 256,
			tools: [],
			executeTool: async () => ({ content: "" }),
			messages: [{ type: "user" as const, content: "no session query" }],
			evolution: { enabled: false as const, home },
		};
		await drain(runQuery(opts) as AsyncGenerator<unknown>);
		expect(findActId(home, cwd).length).toBe(0); // no Act without a session
	});

	test("M3: natural stop with NO completion gate → Act verified (trusted stop, conversational evidence)", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		// No completion gate installed: the engine's natural-stop fallback is the
		// completion authority. A bare prose turn with no tool work is classified
		// HONESTLY as conversational (nothing to verify), and the Act closes
		// VERIFIED — never a fabricated mutation/claim proof.
		const provider = stubProvider([
			{ type: "text", content: "I've completed the task." },
			{ type: "done", stopReason: "stop", outcome: "VERIFIED" } as CompletionEvent,
		]);
		await drain(runQuery(baseOpts(provider, { cwd, handle }, home)) as AsyncGenerator<unknown>);
		const ids = findActId(home, cwd);
		expect(ids.length).toBe(1);
		const act = new ActStore(cwd, home).reopen(ids[0]!);
		expect(act.status).toBe("verified"); // trusted natural stop, conversational class
		expect(act.outcome).toBe("VERIFIED");
		expect(act.evidence.join(" ")).toContain("conversational-turn");
	});

	test("M3: with NO completion gate installed, the engine yields VERIFIED → Act verified", async () => {
		// Strong M3 guarantee at the runQuery level: absent a completion gate, the
		// model's natural stop IS the completion decision. The engine trusts it
		// (engine.ts: natural-stop fallback → VERIFIED) and carries real evidence
		// (tool-execution count or the conversational classification), so the Act
		// closes verified with HONEST evidence — never fabricated.
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const provider = stubProvider([
			{ type: "text", content: "Fixed and verified." },
			{ type: "done", stopReason: "stop", outcome: "VERIFIED" } as CompletionEvent,
		]);
		await drain(runQuery(baseOpts(provider, { cwd, handle }, home)) as AsyncGenerator<unknown>);
		const ids = findActId(home, cwd);
		const act = new ActStore(cwd, home).reopen(ids[0]!);
		expect(act.status).toBe("verified");
		expect(act.outcome).toBe("VERIFIED");
	});

	test("query terminal is coherent and reopenable across a fresh store instance", async () => {
		const { home, cwd } = homeAndCwd();
		const handle = createSession(cwd, home);
		const provider = stubProvider([
			{ type: "text", content: "done thinking" },
			{ type: "done", stopReason: "stop", outcome: "INCONCLUSIVE" } as CompletionEvent,
		]);
		await drain(runQuery(baseOpts(provider, { cwd, handle }, home)) as AsyncGenerator<unknown>);
		const ids = findActId(home, cwd);
		const act = new ActStore(cwd, home).reopen(ids[0]!);
		// terminalAt set, evidence array present, no partial state.
		expect(act.terminalAt).not.toBeNull();
		expect(Array.isArray(act.evidence)).toBe(true);
		expect(act.version).toBe(1);
	});
});
