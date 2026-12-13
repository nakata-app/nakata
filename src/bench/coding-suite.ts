/**
 * Fixed real-edit/test coding task suite: the SvelkaBench live counterpart to
 * the six planted-bug fixtures. Each task seeds a stub repo, hands the harness a
 * spec, and grades the result ONLY by whether a held-out test command exits
 * clean — no model judges the output. The task definitions are the ledger: the
 * suite hash below pins them, so a stored result can be checked against the exact
 * tasks it claims to have run. Pure here; the live runner (scripts/coding-suite.ts)
 * spends the provider calls behind an explicit --live guard.
 */

import { createHash } from "node:crypto";

export interface CodingTask {
	id: string;
	category: "feature_impl" | "multi_file" | "algorithm";
	/** Files seeded into the worktree, relative path → content. */
	files: Record<string, string>;
	/** Spec handed to the harness. */
	goal: string;
	/** Held-out grader; clean exit (0) is the only pass signal. */
	verify: string[];
}

const verifyCommand = (testFile: string): string[] => [
	"bun",
	"test",
	"--timeout",
	"30000",
	testFile,
];

export const CODING_SUITE: CodingTask[] = [
	{
		id: "lru_cache",
		category: "feature_impl",
		goal: "Implement the LRU cache in lru.ts so lru.test.ts passes. Capacity-bounded: when full, evicting adds drop the least-recently-used key. get and set both count as a use. Run the tests to verify. Do not stop until they pass.",
		files: {
			"lru.ts": `export class LRU {
  constructor(private capacity: number) {}
  get(key: string): number | undefined {
    return undefined;
  }
  set(key: string, value: number): void {}
}
`,
			"lru.test.ts": `import { test, expect } from "bun:test";
import { LRU } from "./lru.ts";
test("evicts least-recently-used when over capacity", () => {
  const c = new LRU(2);
  c.set("a", 1);
  c.set("b", 2);
  expect(c.get("a")).toBe(1);
  c.set("c", 3);
  expect(c.get("b")).toBeUndefined();
  expect(c.get("a")).toBe(1);
  expect(c.get("c")).toBe(3);
});
test("set on existing key refreshes recency", () => {
  const c = new LRU(2);
  c.set("a", 1);
  c.set("b", 2);
  c.set("a", 10);
  c.set("c", 3);
  expect(c.get("b")).toBeUndefined();
  expect(c.get("a")).toBe(10);
});
`,
		},
		verify: verifyCommand("lru.test.ts"),
	},
	{
		id: "receipt_money",
		category: "multi_file",
		goal: "Implement formatPrice in money.ts (integer cents to a '$D.DD' string, e.g. 1050 -> '$10.50', 5 -> '$0.05') and make renderReceipt in receipt.ts use it so receipt.test.ts passes. Run the tests to verify. Do not stop until they pass.",
		files: {
			"money.ts": `export function formatPrice(cents: number): string {
  return "";
}
`,
			"receipt.ts": `import { formatPrice } from "./money.ts";
export function renderReceipt(items: Array<{ name: string; cents: number }>): string {
  return items.map((i) => i.name).join("\\n");
}
`,
			"receipt.test.ts": `import { test, expect } from "bun:test";
import { formatPrice } from "./money.ts";
import { renderReceipt } from "./receipt.ts";
test("formatPrice renders cents as dollars", () => {
  expect(formatPrice(1050)).toBe("$10.50");
  expect(formatPrice(5)).toBe("$0.05");
  expect(formatPrice(0)).toBe("$0.00");
});
test("renderReceipt uses formatPrice per line", () => {
  const out = renderReceipt([
    { name: "Tea", cents: 350 },
    { name: "Cake", cents: 1200 },
  ]);
  expect(out).toBe("Tea $3.50\\nCake $12.00");
});
`,
		},
		verify: verifyCommand("receipt.test.ts"),
	},
	{
		id: "toposort",
		category: "algorithm",
		goal: "Implement topoSort in toposort.ts: return the nodes in topological order for the given dependency edges, and throw on a cycle. toposort.test.ts defines the exact contract. Run the tests to verify. Do not stop until they pass.",
		files: {
			"toposort.ts": `export function topoSort(nodes: string[], edges: Array<[string, string]>): string[] {
  return [];
}
`,
			"toposort.test.ts": `import { test, expect } from "bun:test";
import { topoSort } from "./toposort.ts";
test("orders dependencies before dependents", () => {
  const order = topoSort(["a", "b", "c"], [["a", "b"], ["b", "c"]]);
  expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
  expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
  expect([...order].sort()).toEqual(["a", "b", "c"]);
});
test("throws on a cycle", () => {
  expect(() => topoSort(["a", "b"], [["a", "b"], ["b", "a"]])).toThrow();
});
`,
		},
		verify: verifyCommand("toposort.test.ts"),
	},
];

/** Canonical sha256 over the task definitions. Changing any seed, goal or
 * grader changes this hash, so a recorded result is bound to the exact suite. */
export function suiteHash(tasks: CodingTask[] = CODING_SUITE): string {
	const canonical = tasks.map((t) => ({
		id: t.id,
		category: t.category,
		goal: t.goal,
		verify: t.verify,
		files: Object.keys(t.files)
			.sort()
			.map((path) => [path, t.files[path]]),
	}));
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export interface CodingTaskResult {
	taskId: string;
	model: string | null;
	agentExitCode: number;
	verifyExitCode: number;
	costUsd: number | null;
	tokens: number | null;
	durationMs: number;
}

/**
 * Build a cli-harness-shaped summary.json so bench:aggregate re-scores these
 * runs on the same leaderboard as every other harness, with no new importer.
 * Pass is the held-out grader (qualityOk); ok is the agent's own clean exit.
 */
export function toCliHarnessSummary(
	results: CodingTaskResult[],
	hash: string,
): {
	createdAt: string;
	goal: string;
	suite: string;
	suiteHash: string;
	results: Array<{
		cli: string;
		caseId: string;
		ok: boolean;
		qualityOk: boolean;
		costUsd: number | null;
		inputTokens: null;
		outputTokens: null;
		model: string | null;
		durationMs: number;
	}>;
} {
	return {
		createdAt: new Date().toISOString(),
		goal: "coding-suite: real edit/test tasks graded by held-out tests",
		suite: "coding-suite",
		suiteHash: hash,
		results: results.map((r) => ({
			cli: "nakata",
			caseId: r.taskId,
			ok: r.agentExitCode === 0,
			qualityOk: r.verifyExitCode === 0,
			costUsd: r.costUsd,
			inputTokens: null,
			outputTokens: null,
			model: r.model,
			durationMs: r.durationMs,
		})),
	};
}
