import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberGraph } from "./mnemon-graph.ts";
import {
	memoryEvidenceScore,
	resetMnemonicsCircuitBreakerForTests,
	retrieveTurnMemory,
	type FetchLike,
} from "./mnemonics-turn.ts";
import {
	buildTurnMemoryPayload,
	sanitizeEphemeralLeakage,
} from "./mnemonics-writeback.ts";

const envKeys = [
	"SVELKA_MNEMONICS_URL",
	"SVELKA_MEMORY_PER_TURN",
	"SVELKA_MEMORY_RETRIEVAL_MODE",
	"NAKATA_MEMORY_SEMANTIC_FACTS",
	"NAKATA_RUNTIME_HOME",
	"PROFILE",
] as const;
const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const homes: string[] = [];

function fakeRows(results: unknown[]): FetchLike {
	return async () => new Response(JSON.stringify({ results }), {
		status: 200, headers: { "content-type": "application/json" },
	});
}
async function recall(results: unknown[], query = "provider incident") {
	return retrieveTurnMemory({ cwd: "/repo", query, fetchImpl: fakeRows(results) });
}
function localHome(): string {
	const home = mkdtempSync(join(tmpdir(), "gen039-mnemonics-"));
	homes.push(home);
	process.env.NAKATA_RUNTIME_HOME = home;
	delete process.env.PROFILE;
	return home;
}
function episode(id: number, text: string, meta: Record<string, unknown> = {}) {
	return { id, text, score: 0.7, meta: { kind: "episode", project: "/repo", ...meta } };
}

beforeEach(() => {
	resetMnemonicsCircuitBreakerForTests();
	process.env.SVELKA_MNEMONICS_URL = "http://127.0.0.1:7810";
	process.env.SVELKA_MEMORY_PER_TURN = "1";
	delete process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
	delete process.env.SVELKA_MEMORY_RETRIEVAL_MODE;
});
afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
	for (const key of envKeys) {
		const value = previous[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe("GEN-039 pre-truncation rescue / temporal / dedup: 6/6", () => {
	it("1/6 rescues same-workspace rows 6..8 after five foreign workspace hits", async () => {
		const firstFive = Array.from({ length: 5 }, (_, index) =>
			episode(index + 1, "foreign " + index, { project: "/other-repo" }));
		const rows = [...firstFive,
			episode(6, "same-project sixth"), episode(7, "same-project seventh"),
			episode(8, "same-project eighth")];
		let requestedTopK = 0;
		const result = await retrieveTurnMemory({
			query: "incident", cwd: "/repo",
			fetchImpl: async (_input, init) => {
				requestedTopK = JSON.parse(String(init?.body)).top_k;
				return new Response(JSON.stringify({ results: rows }), { status: 200 });
			},
		});
		expect(requestedTopK).toBe(50);
		expect(result?.entries.map((item) => item.id)).toEqual([6, 7, 8]);
		expect(result?.promptSection).not.toContain("foreign");
	});

	it("2/6 filters explicit superseded status before the five-slot limit", async () => {
		const rows = Array.from({ length: 5 }, (_, i) =>
			episode(i + 1, "retired " + i, { status: "superseded", verified: true }));
		rows.push(episode(6, "live restored outcome", { verified: true }));
		const result = await recall(rows);
		expect(result?.entries.map((entry) => entry.id)).toEqual([6]);
		expect(memoryEvidenceScore({ status: "superseded" })).toBe(0);
	});

	it("3/6 excludes expired and future-dated notes; accepts malformed dates as unspecified", async () => {
		const now = Date.now();
		const rows = [
			episode(1, "expired", { valid_until: new Date(now - 60_000).toISOString() }),
			episode(2, "not yet valid", { valid_from: now + 60_000 }),
			episode(3, "active", { valid_from: new Date(now - 60_000).toISOString(),
				valid_until: new Date(now + 60_000).toISOString() }),
			episode(4, "unknown interval", { valid_until: "not-a-date" }),
		];
		const result = await recall(rows);
		expect(result?.entries.map((entry) => entry.id)).toEqual([3, 4]);
		expect(memoryEvidenceScore({ valid_until: new Date(now - 1).toISOString() }, now)).toBe(0);
		expect(memoryEvidenceScore({ valid_from: now + 1 }, now)).toBe(0);
	});

	it("4/6 supersedes old IDs even when the old row ranks earlier", async () => {
		const rows = [episode(40, "outdated recovery", { verified: true }),
			episode(41, "new recovery steps", { verified: true, supersedes: [40] })];
		const result = await recall(rows);
		expect(result?.entries.map((entry) => entry.id)).toEqual([41]);
	});

	it("5/6 deduplicates canonical keys, preserving the higher-evidence candidate", async () => {
		const rows = [
			episode(1, "low evidence", { canonical_key: "fix:checkout", verified: false,
				retrieval_failure_count: 6 }),
			episode(2, "high evidence", { canonical_key: "fix:checkout", verified: true,
				retrieval_success_count: 6 }),
			episode(3, "distinct verified", { canonical_key: "fix:other" }),
		];
		const result = await recall(rows);
		expect(result?.entries.map((entry) => entry.id)).toEqual([2, 3]);
	});

	it("6/6 removes duplicate display bodies and fills five unique slots from deeper rows", async () => {
		const rows = [
			episode(1, "  Retry   safely "), episode(2, "retry safely"),
			episode(3, "  RETRY safely  "), episode(4, "step b"),
			episode(5, "step c"), episode(6, "step d"), episode(7, "step e"),
		];
		const result = await recall(rows);
		expect(result?.entries.map((entry) => entry.id)).toEqual([1, 4, 5, 6, 7]);
		expect(result?.entries.length).toBe(5);
	});
});

describe("GEN-039 evidence and causal graph: 4/4", () => {
	it("1/4 verified high-evidence episode beats similarly relevant failing ambient", async () => {
		const result = await recall([
			{ ...episode(1, "repeated attempt", { verified: false, retrieval_failure_count: 6 }), score: 0.78 },
			{ ...episode(2, "verified correction", { verified: true, retrieval_success_count: 6 }), score: 0.74 },
		]);
		expect(result?.entries.map((entry) => entry.id)).toEqual([2, 1]);
	});

	it("2/4 equal retrieval/evidence ranks preserve original daemon order", async () => {
		const result = await recall([episode(31, "first"), episode(32, "second")]);
		expect(result?.entries.map((entry) => entry.id)).toEqual([31, 32]);
	});

	it("3/4 preserves a graph triple when five verified episodes occupy all slots", async () => {
		const home = localHome();
		rememberGraph([
			{ id: "retry-storm", label: "retry storm" },
			{ id: "checkout-outage", label: "checkout outage" },
		], [
			{ from: "retry-storm", to: "checkout-outage", relation: "causes",
				context: "checkout-outage retry storm" },
		], { homeDir: home, namespace: "default" });
		const result = await recall(
			Array.from({ length: 5 }, (_, i) =>
				episode(100 + i, "verified episode " + i, { verified: true })),
			"checkout-outage retry storm",
		);
		expect(result?.entries).toHaveLength(5);
		expect(result?.entries.filter((entry) => entry.meta?.kind === "graph")).toHaveLength(1);
		expect(result?.entries.slice(0, 4).map((entry) => entry.id)).toEqual([100, 101, 102, 103]);
	});

	it("4/4 traces an upstream cause and a prevention edge for why-diagnostics", async () => {
		const home = localHome();
		rememberGraph([
			{ id: "root", label: "retry storm" },
			{ id: "queue", label: "queue backlog" },
			{ id: "outage", label: "checkout-outage" },
			{ id: "breaker", label: "circuit breaker" },
		], [
			{ from: "root", to: "queue", relation: "causes", context: "hidden upstream" },
			{ from: "queue", to: "outage", relation: "causes", context: "checkout-outage" },
			{ from: "breaker", to: "outage", relation: "prevents", context: "mitigation" },
		], { homeDir: home, namespace: "default" });
		const result = await recall([episode(1, "incident report")], "why did checkout-outage happen?");
		const triples = result?.entries.filter((item) => item.meta?.kind === "graph").map((item) => item.text) ?? [];
		expect(triples.some((item) => item.includes("retry storm causes queue backlog"))).toBe(true);
		expect(triples.some((item) => item.includes("queue backlog causes checkout-outage"))).toBe(true);
		expect(triples.some((item) => item.includes("circuit breaker prevents checkout-outage"))).toBe(true);
	});
});

describe("GEN-039 sanitized writeback / runbook preservation: 5/5", () => {
	const paths = [
		"/Users/macmini/.nakata/worktrees/w1/src/a.ts",
		"/Users/macmini/.nakata/peer-worktrees/p2/src/b.ts",
		"~/.svelka/worktrees/w3/x.ts",
		"/var/tmp/probe.json",
		"/private/var/folders/aa/bb/T/out.log",
	];
	const forbidden = [
		"/Users/macmini/", "peer-worktrees/p2", ".svelka/worktrees",
		"/var/tmp/probe", "/private/var/folders/",
	];

	it("1/5 q_leak=0 across five required worktree and temporary path examples", () => {
		const sanitized = sanitizeEphemeralLeakage(paths.join(" then "));
		expect(sanitized).toContain("<worktree>");
		expect(sanitized).toContain("<ephemeral>");
		expect(forbidden.filter((fragment) => sanitized.includes(fragment))).toHaveLength(0);
		expect(paths.filter((path) => sanitized.includes(path))).toHaveLength(0);
	});

	it("2/5 sanitizes path leakage in both user and assistant text", () => {
		const payload = buildTurnMemoryPayload({
			userText: "Request " + paths.join(" "),
			assistantText: "Verified " + paths.join(" "),
			cwd: "/repo", sessionId: "leak", outcome: "VERIFIED",
		})!;
		expect(forbidden.filter((fragment) => payload.texts[0].includes(fragment))).toHaveLength(0);
		expect(payload.texts[0].match(/<worktree>/g)?.length).toBe(6);
		expect(payload.texts[0].match(/<ephemeral>/g)?.length).toBe(4);
	});

	it("3/5 retains a 3200-character answer tail runbook in text and <=300-char summary", () => {
		const payload = buildTurnMemoryPayload({
			userText: "restore checkout", cwd: "/repo", sessionId: "tail",
			assistantText: "Early analysis. " + "a".repeat(3150) +
				" Verified runbook: Edit src/memory/mnemonics-turn.ts -> Test bun test src/memory",
			outcome: "VERIFIED",
		})!;
		expect(payload.texts[0]).toContain("Verified runbook: Edit src/memory/mnemonics-turn.ts");
		expect(payload.summary).toContain("Verified runbook:");
		expect(payload.summary.length).toBeLessThanOrEqual(300);
	});

	it("4/5 survives buildTurnMemoryPayload -> retrieveTurnMemory round-trip", async () => {
		const payload = buildTurnMemoryPayload({
			userText: "fix checkout", cwd: "/repo", sessionId: "roundtrip",
			assistantText: "A".repeat(3100) +
				" Verified runbook: Edit src/memory/mnemonics-turn.ts -> Test bun test src/memory",
			outcome: "VERIFIED",
		})!;
		const result = await recall([{ id: 1000, text: payload.texts[0], summary: payload.summary,
			meta: { ...payload.meta, canonical_key: payload.canonical_key } }]);
		expect(result?.promptSection).toContain("Verified runbook:");
		expect(result?.promptSection).toContain("Test bun test src/memory");
	});

	it("5/5 bounds very long uniform assistant output to <=2400 characters", () => {
		const payload = buildTurnMemoryPayload({
			userText: "x", assistantText: "y".repeat(10_000),
			cwd: "/repo", sessionId: "repeat",
		})!;
		const outcome = payload.texts[0].split("Outcome: ")[1] ?? "";
		expect(outcome.length).toBeLessThanOrEqual(2_400);
		expect(payload.texts[0].length).toBeLessThan(4_000);
	});
});