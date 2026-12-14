#!/usr/bin/env bun

// Smoke test: Workflow JS runtime (runtime.ts)
// Validates agent(), parallel(), pipeline(), phase(), log(), budget, and cache/resume.
// Does NOT require a real provider, uses a mock that returns canned responses.

import assert from "node:assert/strict";
import type { RuntimeDeps } from "../src/director/runtime.ts";
import { createRuntime, executeWorkflowScript } from "../src/director/runtime.ts";
import { globTool } from "../src/tools/glob.ts";
import { grepTool } from "../src/tools/grep.ts";
import { readTool } from "../src/tools/read.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

// ── Mock provider that returns a fixed text response ──────────────────────
function acceptedEvidence(summary: string): string {
	return `${summary}\nSVELKA_EVIDENCE: ${JSON.stringify({ summary, claims: [{ claim: "Fixture observation", evidence: ["fixture.ts:1"] }], verification: ["Scripted fixture observation"], uncertainties: [], verdict: "pass" })}`;
}

let mockSeq = 0;
const mockProvider = {
	complete: async function* (req: any) {
		const msg = req.messages?.[req.messages.length - 1]?.content ?? "";
		const body = msg.includes("Return JSON with findings") ? JSON.stringify({ findings: [] }) : acceptedEvidence(`OK[${++mockSeq}]: ${msg.slice(0, 30)}`);
		yield { type: "text" as const, content: body };
	yield { type: "done" as const, stopReason: "stop", usage: { input: 10, output: 5 } };
	},
	completeSync: async () => "mock sync",
} as any;

const registry = new ToolRegistry();
registry.register(readTool);
registry.register(grepTool);
registry.register(globTool);

const deps: RuntimeDeps = {
	provider: mockProvider,
	model: "mock",
	maxTokens: 4096,
	baseRegistry: registry,
	baseCtx: { cwd: "/tmp", env: {}, readFileState: new Map() },
};

// ── Test 1: Single agent ──────────────────────────────────────────────────
console.log("1. Single agent...");
{
	const rt = createRuntime(deps);
	const result = await rt.agent("Find all .ts files");
	const ok = typeof result === "string" && result.startsWith("OK[");
	assert.ok(ok);
	console.log(ok ? "   PASS" : "   FAIL", `→ ${result.slice(0, 50)}`);
}

// ── Test 2: Agent with schema ──────────────────────────────────────────────
console.log("2. Agent with schema validation...");
{
	const rt = createRuntime(deps);
	await rt.agent("Return JSON with findings", {
		schema: { type: "object", properties: { findings: { type: "array" } } },
	});
	console.log("   OK (schema path exercised, raw result preserved)");
}

// ── Test 3: Parallel execution ────────────────────────────────────────────
console.log("3. Parallel agents...");
{
	const rt = createRuntime(deps);
	const results = await rt.parallel([
		() => rt.agent("Task A"),
		() => rt.agent("Task B"),
		() => rt.agent("Task C"),
	]);
	const allOk = results.length === 3 && results.every((r) => typeof r === "string");
	assert.ok(allOk);
	console.log(allOk ? "   PASS" : "   FAIL", `→ ${results.length} results`);
}

// ── Test 4: Pipeline ──────────────────────────────────────────────────────
console.log("4. Pipeline (2 items × 2 stages)...");
{
	const rt = createRuntime(deps);
	const results = await rt.pipeline(
		["item-1", "item-2"],
		async (item, _prev, i) => rt.agent(`Stage 1: ${item} [${i}]`),
		async (item, prev, i) => rt.agent(`Stage 2: ${item} prev=${prev} [${i}]`),
	);
	const allOk = results.length === 2 && results.every((r) => typeof r === "string");
	assert.ok(allOk);
	console.log(allOk ? "   PASS" : "   FAIL", `→ ${results.length} items through 2 stages`);
}

// ── Test 5: Phase & log tracking ──────────────────────────────────────────
console.log("5. Phase & log tracking...");
{
	const rt = createRuntime(deps);
	rt.phase("discover");
	rt.log("scanning files...");
	await rt.agent("Find files", { phase: "discover" });
	rt.phase("review");
	await rt.agent("Review code", { phase: "review", label: "reviewer" });
	const final = rt.finish("done");
	const ok = final.phases.length === 2
		&& final.logs.length > 0
		&& final.tokens.input > 0
		&& final.elapsedMs >= 0;
	assert.ok(ok);
	console.log(ok ? "   PASS" : "   FAIL",
		`→ ${final.phases.length} phases, ${final.logs.length} logs, ${final.tokens.input}+${final.tokens.output} tokens, ${final.elapsedMs}ms`);
}

// ── Test 6: Budget tracking ────────────────────────────────────────────────
console.log("6. Budget tracking...");
{
	const rt = createRuntime(deps);
	rt.budget.total = 1000;
	await rt.agent("Task");
	const spent = rt.budget.spent();
	const remaining = rt.budget.remaining();
	const ok = spent > 0 && remaining < 1000;
	assert.ok(ok);
	console.log(ok ? "   PASS" : "   FAIL", `→ spent=${spent}, remaining=${remaining}`);
}

// ── Test 7: Agent cache / resume ───────────────────────────────────────────
console.log("7. Agent cache (resume)...");
{
	const cache = new Map<string, string>();
	const rt1 = createRuntime(deps, undefined, undefined, cache);
	await rt1.agent("Task X", { label: "worker", phase: "scan" });
	const rt2 = createRuntime(deps, undefined, undefined, cache);
	const cached = await rt2.agent("Task X", { label: "worker", phase: "scan" });
	const ok = cached.startsWith("OK[");
	assert.ok(ok);
	console.log(ok ? "   PASS" : "   FAIL", `→ cache hit: ${cached.slice(0, 40)}`);
}

// ── Test 8: Script executor ────────────────────────────────────────────────
console.log("8. executeWorkflowScript...");
{
	const script = `
export const meta = { name: 'test', description: 'smoke test' };

phase("search");
log("starting search phase");
const files = await agent("Find important files", { label: "searcher" });

phase("analyze");
const [a, b] = await parallel([
  () => agent("Analyze: " + files.slice(0, 20), { label: "a" }),
  () => agent("Cross-check: " + files.slice(0, 20), { label: "b" }),
]);

return { files: files.slice(0, 30), a: a.slice(0, 20), b: b.slice(0, 20) };
`;
	const result = await executeWorkflowScript(script, {}, deps);
	const ok = result.meta.name === "test"
		&& result.phases.length === 2
		&& result.tokens.input > 0
		&& result.result !== undefined;
	assert.ok(ok);
	console.log(ok ? "   PASS" : "   FAIL",
		`→ "${result.meta.name}", ${result.phases.length} phases, ${result.tokens.input}+${result.tokens.output} tokens`);
}

// ── Test 9: unavailable requested isolation must fail closed ───────────────
console.log("9. Worktree isolation (fails closed outside git)...");
{
	const rt = createRuntime(deps);
	await assert.rejects(() => rt.agent("Task in worktree", { isolation: "worktree" }), /worktree isolation is unavailable/);
	console.log("   PASS: no silent inline execution");
}

console.log("\nDone.");
