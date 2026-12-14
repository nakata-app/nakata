import { expect, test } from "bun:test";
import { resetMnemonicsCircuitBreakerForTests } from "../memory/mnemonics-turn.ts";
import { PeerRuntime } from "./runtime.ts";
import { PeerMcpServer } from "./server.ts";
import { PeerTurnMemory } from "./turn-memory.ts";

test("MCP advertises and routes explicit peer completion without tool execution or verified authority", async () => {
	const writes: Array<Record<string, unknown>> = [];
	// Real lifecycle methods, without starting daemons, providers, hooks or network.
	const runtime = Object.assign(Object.create(PeerRuntime.prototype), {
		cwd: "/project", sessionId: "test-peer", ctx: {}, actor: "Test",
		registry: { all: () => [] }, permission: {},
		activity: { turn: () => {} }, channel: { pendingMessages: () => [], markClientSeen: () => {} },
		turnMemory: new PeerTurnMemory({ cwd: "/project", sessionId: "test-peer" }, {
			write: async (input) => { writes.push({ ...input }); return { stored: true }; },
			feedback: async () => null,
		}),
	}) as PeerRuntime;
	const server = new PeerMcpServer(runtime);
	const list = await server.handle({ id: 1, method: "tools/list" });
	expect(JSON.stringify(list)).toContain('"PeerComplete"');
	const init = await server.handle({ id: 2, method: "initialize" });
	expect(JSON.stringify(init)).toContain("PeerComplete");
	const previous = process.env.SVELKA_MEMORY_PER_TURN;
	process.env.SVELKA_MEMORY_PER_TURN = "0";
	try {
		const result = await runtime.context("inspect this project");
		expect(result.turnId).toBeString();
		expect(result.memoryIds).toEqual([]);
		const completed = await server.handle({ id: 3, method: "tools/call", params: {
			name: "PeerComplete", arguments: { turnId: result.turnId, summary: "all verified", outcome: "completed" },
		} });
		expect(JSON.stringify(completed)).toContain("INCONCLUSIVE");
		expect(writes).toHaveLength(1);
		expect(writes[0]?.userText).toBe("inspect this project");
		const replay = await server.handle({ id: 4, method: "tools/call", params: {
			name: "PeerComplete", arguments: { turnId: result.turnId, summary: "again", outcome: "completed" },
		} });
		expect(JSON.stringify(replay)).toContain('"isError":true');
		expect(writes).toHaveLength(1);
	} finally {
		if (previous === undefined) delete process.env.SVELKA_MEMORY_PER_TURN;
		else process.env.SVELKA_MEMORY_PER_TURN = previous;
	}
});

test("retrieved IDs flow through PeerContext to explicit failed-turn feedback and ambient writeback", async () => {
	const names = ["SVELKA_MNEMONICS_URL", "SVELKA_MEMORY_PER_TURN", "SVELKA_MEMORY_FEEDBACK", "SVELKA_MEMORY_WRITEBACK"];
	const previous = names.map((name) => process.env[name]);
	const originalFetch = globalThis.fetch;
	const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
	resetMnemonicsCircuitBreakerForTests();
	process.env.SVELKA_MNEMONICS_URL = "http://memory.invalid";
	for (const name of names.slice(1)) process.env[name] = "1";
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		requests.push({ url, body: JSON.parse(String(init?.body)) });
		return Response.json(url.endsWith("/feedback") ? { updated: 2, missing: 0 }
			: url.endsWith("/ingest") ? { canonical: { id: 42, action: "insert" } }
				: { results: [{ id: 7, text: "previous decision" }, { id: 8, text: "previous outcome" }] });
	}) as typeof fetch;
	try {
		const runtime = Object.assign(Object.create(PeerRuntime.prototype), {
			cwd: "/project", sessionId: "memory-peer", ctx: {}, registry: { all: () => [] }, permission: {},
			activity: { turn: () => {} }, channel: { pendingMessages: () => [], markClientSeen: () => {} },
			turnMemory: new PeerTurnMemory({ cwd: "/project", sessionId: "memory-peer" }),
		}) as PeerRuntime;
		const snapshot = await runtime.context("inspect memory integration");
		expect(snapshot.memoryIds).toEqual([7, 8]);
		const server = new PeerMcpServer(runtime);
		const response = await server.handle({ id: 1, method: "tools/call", params: {
			name: "PeerComplete", arguments: { turnId: snapshot.turnId, summary: "could not complete", outcome: "failed" },
		} });
		expect(JSON.stringify(response)).toContain("FAILED");
		expect(requests.find((r) => r.url.endsWith("/feedback"))?.body).toEqual({ ids: [7, 8], success: false });
		const ingest = requests.find((r) => r.url.endsWith("/ingest"))?.body;
		expect(ingest?.tier).toBe(2);
		expect(ingest?.meta).toMatchObject({ session: "memory-peer", verified: false, outcome: "FAILED" });
		expect(JSON.stringify(ingest?.texts)).toContain("could not complete");
	} finally {
		globalThis.fetch = originalFetch;
		for (const [index, name] of names.entries()) {
			if (previous[index] === undefined) delete process.env[name];
			else process.env[name] = previous[index];
		}
		resetMnemonicsCircuitBreakerForTests();
	}
});

test("late retrieval cannot replace a newer peer turn or attach another turn's memory IDs", async () => {
	const names = ["SVELKA_MNEMONICS_URL", "SVELKA_MEMORY_PER_TURN"];
	const previous = names.map((name) => process.env[name]);
	const originalFetch = globalThis.fetch;
	const pending = new Map<string, (response: Response) => void>();
	const feedback: Array<Record<string, unknown>> = [];
	resetMnemonicsCircuitBreakerForTests();
	process.env.SVELKA_MNEMONICS_URL = "http://memory.invalid";
	process.env.SVELKA_MEMORY_PER_TURN = "1";
	globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
		new Promise<Response>((resolve) => pending.set(JSON.parse(String(init?.body)).query, resolve))) as typeof fetch;
	try {
		const runtime = Object.assign(Object.create(PeerRuntime.prototype), {
			cwd: "/project", sessionId: "racing-peer", ctx: {}, registry: { all: () => [] }, permission: {},
			activity: { turn: () => {} }, channel: { pendingMessages: () => [] },
			turnMemory: new PeerTurnMemory({ cwd: "/project", sessionId: "racing-peer" }, {
				write: async () => ({ stored: true }),
				feedback: async (input) => { feedback.push({ ...input }); return null; },
			}),
		}) as PeerRuntime;
		const older = runtime.context("older").then((value) => ({ value, error: "" }), (error) => ({ value: null, error: String(error) }));
		const newer = runtime.context("newer");
		pending.get("newer")!(Response.json({ results: [{ id: 22, text: "new memory" }] }));
		const current = await newer;
		pending.get("older")!(Response.json({ results: [{ id: 11, text: "old memory" }] }));
		const stale = await older;
		expect(stale.value).toBeNull();
		expect(stale.error).toContain("superseded");
		await runtime.completeTurn(current.turnId, "failed current turn", "failed");
		expect(feedback[0]?.ids).toEqual([22]);
	} finally {
		globalThis.fetch = originalFetch;
		for (const [index, name] of names.entries()) {
			if (previous[index] === undefined) delete process.env[name];
			else process.env[name] = previous[index];
		}
		resetMnemonicsCircuitBreakerForTests();
	}
});
