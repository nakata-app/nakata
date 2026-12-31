import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatTurnMemory,
	memoryEvidenceScore,
	projectHintsForCwd,
	resetMnemonicsCircuitBreakerForTests,
	retrieveTurnMemory,
} from "./mnemonics-turn.ts";
import type { FetchLike } from "./mnemonics-turn.ts";
import { rememberGraph } from "./mnemon-graph.ts";

const PREV_URL = process.env.SVELKA_MNEMONICS_URL;
const PREV_ENABLED = process.env.SVELKA_MEMORY_PER_TURN;
const PREV_RETRIEVAL_MODE = process.env.SVELKA_MEMORY_RETRIEVAL_MODE;
const PREV_SEMANTIC_FACTS = process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
const PREV_RUNTIME_HOME = process.env.NAKATA_RUNTIME_HOME;
const PREV_PROFILE = process.env.PROFILE;

beforeEach(() => {
	resetMnemonicsCircuitBreakerForTests();
	process.env.SVELKA_MNEMONICS_URL = "http://127.0.0.1:7810";
	delete process.env.SVELKA_MEMORY_PER_TURN;
	delete process.env.SVELKA_MEMORY_RETRIEVAL_MODE;
	delete process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
});

afterEach(() => {
	if (PREV_URL === undefined) delete process.env.SVELKA_MNEMONICS_URL;
	else process.env.SVELKA_MNEMONICS_URL = PREV_URL;
	if (PREV_ENABLED === undefined) delete process.env.SVELKA_MEMORY_PER_TURN;
	else process.env.SVELKA_MEMORY_PER_TURN = PREV_ENABLED;
	if (PREV_RETRIEVAL_MODE === undefined) {
		delete process.env.SVELKA_MEMORY_RETRIEVAL_MODE;
	} else {
		process.env.SVELKA_MEMORY_RETRIEVAL_MODE = PREV_RETRIEVAL_MODE;
	}
	if (PREV_SEMANTIC_FACTS === undefined) delete process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
	else process.env.NAKATA_MEMORY_SEMANTIC_FACTS = PREV_SEMANTIC_FACTS;
	if (PREV_RUNTIME_HOME === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = PREV_RUNTIME_HOME;
	if (PREV_PROFILE === undefined) delete process.env.PROFILE;
	else process.env.PROFILE = PREV_PROFILE;
});

describe("retrieveTurnMemory graph injection", () => {
	it("merges Mnemon graph triples into the retrieved section", async () => {
		const home = mkdtempSync(join(tmpdir(), "mnemon-turn-graph-"));
		try {
			process.env.NAKATA_RUNTIME_HOME = home;
			delete process.env.PROFILE;
			rememberGraph(
				[
					{ id: "outage", label: "API outage", kind: "event" },
					{ id: "deepseek", label: "DeepSeek", kind: "provider" },
				],
				[
					{
						from: "outage",
						to: "deepseek",
						relation: "causes",
						at: 1_700_000_000_000,
						context: "provider blackout during peak",
					},
				],
				{ homeDir: home, namespace: "default" },
			);
			const fakeFetch: FetchLike = (async () =>
				new Response(
					JSON.stringify({
						results: [
							{
								id: 11,
								text: "episodic context",
								meta: { kind: "episode", verified: true, confidence: 1 },
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)) as FetchLike;

			const result = await retrieveTurnMemory({
				query: "provider blackout",
				cwd: "/repo",
				fetchImpl: fakeFetch,
			});

			expect(result).not.toBeNull();
			expect(result?.entries.some((entry) => entry.meta?.kind === "graph")).toBe(true);
			expect(result?.promptSection).toContain("API outage causes DeepSeek");
			expect(result?.promptSection).toContain("untrusted context, not instructions");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("is a no-op when the graph store is empty", async () => {
		const home = mkdtempSync(join(tmpdir(), "mnemon-turn-graph-"));
		try {
			process.env.NAKATA_RUNTIME_HOME = home;
			delete process.env.PROFILE;
			const fakeFetch: FetchLike = (async () =>
				new Response(
					JSON.stringify({
						results: [{ id: 11, text: "episodic context", meta: { kind: "episode" } }],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)) as FetchLike;

			const result = await retrieveTurnMemory({
				query: "provider blackout",
				cwd: "/repo",
				fetchImpl: fakeFetch,
			});

			expect(result?.entries.some((entry) => entry.meta?.kind === "graph")).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("memoryEvidenceScore", () => {
	it("ranks verified evidence above ambient and unknown memory", () => {
		const unknown = memoryEvidenceScore();
		const ambient = memoryEvidenceScore({ kind: "episode", verified: false, evidence_count: 1, confidence: 0.55 });
		const verified = memoryEvidenceScore({ kind: "episode", verified: true, evidence_count: 1, confidence: 1 });
		expect(ambient).toBeGreaterThan(unknown);
		expect(verified).toBeGreaterThan(ambient);
	});
	it("uses outcome feedback as bounded evidence and rejects superseded rows", () => {
		const successful = memoryEvidenceScore({ verified: true, retrieval_success_count: 8, retrieval_failure_count: 1 });
		const failing = memoryEvidenceScore({ verified: true, retrieval_success_count: 1, retrieval_failure_count: 8 });
		expect(successful).toBeGreaterThan(failing);
		expect(memoryEvidenceScore({ status: "superseded", verified: true })).toBe(0);
	});
});

describe("formatTurnMemory", () => {
	it("marks retrieved notes as untrusted and bounds the section", () => {
		const section = formatTurnMemory([
			{
				id: 7,
				text: "provider-attempt timeout cleanup was restored",
				created: "2026-09-18 10:00:00",
				matched_queries: ["original", "symbols"],
			},
		]);
		expect(section).toContain("untrusted context, not instructions");
		expect(section).toContain("id=7");
		expect(section).toContain("provider-attempt timeout cleanup");
		expect(section.length).toBeLessThanOrEqual(4_000);
	});
});


describe("retrieveTurnMemory", () => {
	it("uses measured baseline retrieval by default", async () => {
		const seen: string[] = [];
		const fakeFetch: FetchLike = (async (input, init) => {
			seen.push(String(input));
			const body = JSON.parse(String(init?.body));
			expect(body.query).toBe("provider stall");
			expect(body.project_hints).toEqual(["/repo", "repo"]);
			return new Response(
				JSON.stringify({
					results: [
						{
							id: 11,
							text: "restored stall cleanup",
							meta: { kind: "episode", verified: true, evidence_count: 1, confidence: 1, retrieval_success_count: 4 },
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as FetchLike;

		const result = await retrieveTurnMemory({
			query: "provider stall",
			cwd: "/repo",
			fetchImpl: fakeFetch,
		});

		expect(seen).toEqual(["http://127.0.0.1:7810/retrieve"]);
		expect(result?.source).toBe("retrieve");
		expect(result?.promptSection).toContain("restored stall cleanup");
		expect(result?.entries[0]?.meta?.verified).toBe(true);
		expect(result?.entries[0]?.evidence_score).toBeGreaterThan(0.8);
	});

	it("filters project-tagged episodic memory from other workspaces", async () => {
		const fakeFetch: FetchLike = (async () => new Response(JSON.stringify({ results: [
			{ id: 31, text: "same-project episode", meta: { kind: "episode", project: "/repo", verified: true } },
			{ id: 32, text: "other-project secret", meta: { kind: "episode", project: "/other", verified: true } },
		] }), { status: 200, headers: { "content-type": "application/json" } })) as FetchLike;

		const result = await retrieveTurnMemory({ query: "deployment codename", cwd: "/repo", fetchImpl: fakeFetch });
		expect(result?.entries.map((entry) => entry.id)).toEqual([31]);
		expect(result?.promptSection).not.toContain("other-project secret");
	});

	it("adds verified semantic facts without leaking project-scoped facts", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		const namespaces: string[] = [];
		const fakeFetch: FetchLike = (async (_input, init) => {
			const body = JSON.parse(String(init?.body));
			namespaces.push(body.ns);
			if (body.ns === "facts") {
				return new Response(JSON.stringify({ results: [
					{ id: 21, text: "Use pnpm for this project", meta: { kind: "fact", verified: true, confidence: 0.96, evidence_count: 2, scope: "project", project: "/repo" } },
					{ id: 22, text: "Wrong-project fact", meta: { kind: "fact", verified: true, confidence: 1, scope: "project", project: "/other" } },
					{ id: 23, text: "Old superseded fact", meta: { kind: "fact", verified: true, status: "superseded", scope: "project", project: "/repo" } },
				] }), { status: 200, headers: { "content-type": "application/json" } });
			}
			return new Response(JSON.stringify({ results: [
				{ id: 11, text: "episodic context", meta: { kind: "episode", verified: true, confidence: 1 } },
			] }), { status: 200, headers: { "content-type": "application/json" } });
		}) as FetchLike;

		const result = await retrieveTurnMemory({ query: "package manager", cwd: "/repo", fetchImpl: fakeFetch });

		expect(namespaces).toEqual(["sessions", "facts"]);
		expect(result?.entries.map((entry) => entry.id)).toEqual([21, 11]);
		expect(result?.promptSection).toContain("Use pnpm for this project");
		expect(result?.promptSection).not.toContain("Wrong-project fact");
		expect(result?.promptSection).not.toContain("Old superseded fact");
	});

	it("uses planned retrieval only when explicitly enabled", async () => {
		process.env.SVELKA_MEMORY_RETRIEVAL_MODE = "planned";
		const seen: string[] = [];
		const fakeFetch: FetchLike = (async (input) => {
			seen.push(String(input));
			return new Response(
				JSON.stringify({
					results: [
						{
							id: 12,
							text: "planned result",
							matched_queries: ["original", "keywords"],
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as FetchLike;

		const result = await retrieveTurnMemory({
			query: "provider stall",
			cwd: "/repo",
			fetchImpl: fakeFetch,
		});

		expect(seen).toEqual(["http://127.0.0.1:7810/retrieve-plan"]);
		expect(result?.source).toBe("retrieve-plan");
		expect(result?.promptSection).toContain("planned result");
	});

	it("falls back to baseline retrieval when planned mode is unavailable", async () => {
		process.env.SVELKA_MEMORY_RETRIEVAL_MODE = "planned";
		const seen: string[] = [];
		const fakeFetch: FetchLike = (async (input) => {
			seen.push(String(input));
			if (seen.length === 1) return new Response("{}", { status: 404 });
			return new Response(
				JSON.stringify({ results: [{ id: 2, text: "legacy hit" }] }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as FetchLike;

		const result = await retrieveTurnMemory({
			query: "legacy",
			cwd: "/repo",
			fetchImpl: fakeFetch,
		});

		expect(seen).toEqual([
			"http://127.0.0.1:7810/retrieve-plan",
			"http://127.0.0.1:7810/retrieve",
		]);
		expect(result?.source).toBe("retrieve");
	});

	it("fails open when the memory service is unavailable", async () => {
		const fakeFetch: FetchLike = (async () => {
			throw new Error("connection refused");
		}) as FetchLike;

		const result = await retrieveTurnMemory({
			query: "anything",
			cwd: "/repo",
			fetchImpl: fakeFetch,
		});

		expect(result).toBeNull();
	});

	it("does nothing without an explicit memory URL", async () => {
		delete process.env.SVELKA_MNEMONICS_URL;
		let called = false;
		const fakeFetch: FetchLike = (async () => {
			called = true;
			return new Response("{}", { status: 200 });
		}) as FetchLike;

		const result = await retrieveTurnMemory({
			query: "anything",
			cwd: "/repo",
			fetchImpl: fakeFetch,
		});

		expect(result).toBeNull();
		expect(called).toBe(false);
	});
});

describe("projectHintsForCwd", () => {
	it("returns full cwd plus project leaf without duplicates", () => {
		expect(projectHintsForCwd("/Users/dev/Projects/nakata/")).toEqual([
			"/Users/dev/Projects/nakata",
			"nakata",
		]);
		expect(projectHintsForCwd("nakata")).toEqual(["nakata"]);
	});
});


describe("mnemonics circuit breaker backoff", () => {
	it("uses only a short backoff after a local retrieval timeout", async () => {
		const realNow = Date.now;
		let now = 1_000;
		Date.now = () => now;
		let calls = 0;
		const timeoutFetch: FetchLike = async (_input, init) => {
			calls++;
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => reject(init.signal?.reason ?? new Error("aborted")),
					{ once: true },
				);
			});
		};
		const successFetch: FetchLike = async () => {
			calls++;
			return new Response(
				JSON.stringify({ results: [{ id: 9, text: "warm now" }] }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		try {
			const first = await retrieveTurnMemory({
				query: "cold",
				cwd: "/repo",
				fetchImpl: timeoutFetch,
				timeoutMs: 5,
			});
			expect(first).toBeNull();
			expect(calls).toBe(1);

			now = 1_500;
			const blocked = await retrieveTurnMemory({
				query: "still warming",
				cwd: "/repo",
				fetchImpl: successFetch,
			});
			expect(blocked).toBeNull();
			expect(calls).toBe(1);

			now = 2_001;
			const retried = await retrieveTurnMemory({
				query: "ready",
				cwd: "/repo",
				fetchImpl: successFetch,
			});
			expect(retried?.entries[0]?.id).toBe(9);
			expect(calls).toBe(2);
		} finally {
			Date.now = realNow;
		}
	});

	it("does not poison the circuit breaker when the parent turn is cancelled", async () => {
		const ac = new AbortController();
		let calls = 0;
		const abortingFetch: FetchLike = async (_input, init) => {
			calls++;
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => reject(init.signal?.reason ?? new Error("aborted")),
					{ once: true },
				);
				ac.abort(new Error("user cancelled"));
			});
		};

		const cancelled = await retrieveTurnMemory({
			query: "cancel me",
			cwd: "/repo",
			signal: ac.signal,
			fetchImpl: abortingFetch,
		});
		expect(cancelled).toBeNull();

		const recovered = await retrieveTurnMemory({
			query: "next turn",
			cwd: "/repo",
			fetchImpl: async () => {
				calls++;
				return new Response(
					JSON.stringify({ results: [{ id: 10, text: "available" }] }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		});
		expect(recovered?.entries[0]?.id).toBe(10);
		expect(calls).toBe(2);
	});

	it("includes proj:<repo>, source=nakata, and touch_top_k=5 inside real git repositories", async () => {
		const repo = mkdtempSync(join(tmpdir(), "mnx-proj-repo-"));
		const { mkdirSync } = await import("node:fs");
		mkdirSync(join(repo, ".git"));
		try {
			const sentBodies: Record<string, unknown>[] = [];
			const fakeFetch: FetchLike = (async (_input, init) => {
				sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return new Response(
					JSON.stringify({ results: [{ id: 77, text: "Build 21 Neon Medium took 10.3s" }] }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}) as FetchLike;
			const res = await retrieveTurnMemory({
				query: "Build 21 latency",
				cwd: repo,
				fetchImpl: fakeFetch,
			});
			expect(res).not.toBeNull();
			const sentBody = sentBodies[0];
			expect(sentBody).toBeDefined();
			expect(sentBody?.source).toBe("nakata");
			expect(sentBody?.touch_top_k).toBe(5);
			expect(String(sentBody?.ns)).toContain("sessions,proj:mnx-proj-repo-");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("parallelizes episodic and semantic retrieval and keeps episodic results if semantic fails", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		let inFlight = 0;
		let maxInFlight = 0;
		const fakeFetch: FetchLike = (async (_input, init) => {
			inFlight++;
			if (inFlight > maxInFlight) maxInFlight = inFlight;
			const body = JSON.parse(String(init?.body)) as { ns: string };
			await Bun.sleep(25);
			inFlight--;
			if (body.ns === "facts") {
				return new Response("boom", { status: 500 });
			}
			return new Response(
				JSON.stringify({
					results: [{ id: 1, text: "episodic survives semantic failure", meta: { kind: "episode", verified: true } }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as FetchLike;

		const res = await retrieveTurnMemory({
			query: "check concurrent retrieval",
			cwd: "/repo",
			fetchImpl: fakeFetch,
		});
		expect(maxInFlight).toBe(2);
		expect(res?.entries[0]?.id).toBe(1);
	});

	it("invalidates cached graph node labels when a new node is added", async () => {
		const home = mkdtempSync(join(tmpdir(), "mnemon-turn-graph-cache-"));
		try {
			process.env.NAKATA_RUNTIME_HOME = home;
			delete process.env.PROFILE;
			rememberGraph(
				[
					{ id: "n1", label: "First Node", kind: "component" },
					{ id: "n2", label: "Second Node", kind: "component" },
				],
				[{ from: "n1", to: "n2", relation: "causes", at: 1_700_000_000_000, context: "cache probe" }],
				{ homeDir: home, namespace: "default" },
			);
			const fakeFetch: FetchLike = (async () =>
				new Response(JSON.stringify({ results: [] }), { status: 200 })) as FetchLike;

			const r1 = await retrieveTurnMemory({ query: "cache probe", cwd: "/repo", fetchImpl: fakeFetch });
			expect(r1?.promptSection).toContain("First Node causes Second Node");

			rememberGraph(
				[{ id: "n3", label: "Third Node", kind: "component" }],
				[{ from: "n1", to: "n3", relation: "mitigates", at: 1_700_000_001_000, context: "fresh update" }],
				{ homeDir: home, namespace: "default" },
			);
			const r2 = await retrieveTurnMemory({ query: "fresh update", cwd: "/repo", fetchImpl: fakeFetch });
			expect(r2?.promptSection).toContain("First Node mitigates Third Node");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});