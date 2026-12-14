#!/usr/bin/env bun
/**
 * Engine/Harness Runtime Kernel V1 — end-to-end runtime proof.
 *
 * Ties the V1 modules to the REAL engine: proves (1) Kernel V0 within-query
 * continuation still holds via the real engine + observer-backed completion
 * gate, and (2) the same logical work is a durable Act Execution that survives a
 * process boundary and resumes under the same identity through the transition
 * authority + CAS. Deterministic; no network.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AttemptResult, advanceExecution } from "../src/act/execution.ts";
import { recoverExecution, shouldContinue } from "../src/act/recovery.ts";
import { ActStore } from "../src/act/store.ts";
import { type EngineEvent, runAgent } from "../src/agent/engine.ts";
import { createCompletionGate } from "../src/evolution/completion-gate.ts";
import { EvolutionObserver } from "../src/evolution/observer.ts";
import type { LLMProvider } from "../src/provider/provider.ts";

let pass = 0, fail = 0;
const check = (n: string, c: boolean) => { c ? (pass++, console.error(`  ok   ${n}`)) : (fail++, console.error(`  FAIL ${n}`)); };

function scripted(turns: Array<Array<Record<string, unknown>>>) {
	let i = 0, calls = 0;
	const p: LLMProvider = {
		type: "openai", model: "fixture",
		async *complete() {
			calls++;
			const events = turns[Math.min(i++, turns.length - 1)] ?? [];
			for (const e of events) yield e as never;
			yield { type: "done", stopReason: events.some(e => e.type === "tool_call") ? "tool_calls" : "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
	return { p, calls: () => calls };
}

async function partA(): Promise<void> {
	// Kernel V0 preserved: real engine + real observer-backed gate, one request,
	// nonterminal stops continue internally, exactly one VERIFIED done.
	const cwd = mkdtempSync(join(tmpdir(), "ehv1-a-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "t@t"], { cwd });
		execFileSync("git", ["config", "user.name", "t"], { cwd });
		writeFileSync(join(cwd, "f.txt"), "BROKEN\n");
		execFileSync("git", ["add", "-A"], { cwd });
		execFileSync("git", ["commit", "-qm", "i"], { cwd });
		const { p, calls } = scripted([
			[{ type: "text", content: "Let me inspect." }, { type: "tool_call", toolCall: { id: "r", name: "Read", input: { path: "f.txt" } } }],
			[{ type: "text", content: "I found the problem. I'll continue by updating the affected modules." }],
			[{ type: "tool_call", toolCall: { id: "e", name: "Edit", input: { path: "f.txt" } } }],
			[{ type: "text", content: "The patch is applied. Next I'll run verification." }],
			[{ type: "text", content: "Running verification." }, { type: "tool_call", toolCall: { id: "b", name: "Bash", input: { command: "#check[id=v scope=PROJECT] grep -q FIXED f.txt" } } }],
			[{ type: "text", content: "Verification passed. Fixed." }],
		]);
		const obs = new EvolutionObserver({ sessionId: "a", cwd, model: "fixture", systemPrompt: "x", tools: [], messages: [] });
		const gate = createCompletionGate({ maxCorrectiveRetries: 3, collect: async ({ stopReason }) => obs.collect(stopReason) });
		const exec = async (c: { name: string }) => c.name === "Edit" ? (writeFileSync(join(cwd, "f.txt"), "FIXED\n"), { content: "edited" }) : { content: "ok" };
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({ provider: p, systemPrompt: "x", model: "fixture", maxTokens: 10, tools: [], executeTool: exec as never, messages: [{ type: "user", content: "fix and verify" }], completionGate: gate })) { obs.observe(ev); events.push(ev); }
		const dones = events.filter((e) => e.type === "done") as Array<EngineEvent & { outcome?: string }>;
		check("A: Kernel V0 preserved — 6 attempts, one VERIFIED done", calls() === 6 && dones.length === 1 && dones[0]?.outcome === "VERIFIED");
	} finally { rmSync(cwd, { recursive: true, force: true }); }
}

function applyAttempt(store: ActStore, id: string, a: AttemptResult) {
	const act = store.reopen(id);
	const t = advanceExecution({ status: act.status, version: act.cursor }, a);
	if (t.op === "continue") return store.record(id, { reason: t.reason }, a.baseVersion);
	if (t.op === "suspend") return store.suspend(id, t.detail, a.baseVersion);
	if (t.op === "cancel") return store.cancel(id, t.detail, a.baseVersion);
	if (t.op === "close") return t.status === "verified" ? store.close(id, { outcome: "VERIFIED", evidence: t.evidence }, a.baseVersion) : store.close(id, { outcome: "FAILED" }, a.baseVersion);
	return null; // stale
}

function partB(): void {
	// Durable Execution survives a process boundary and resumes same identity.
	const home = mkdtempSync(join(tmpdir(), "ehv1-b-"));
	const cwd = "/proj/ehv1";
	try {
		const store = new ActStore(cwd, home);
		const exec = store.open({ sessionId: "s", goal: "Inspect, fix, verify." });
		applyAttempt(store, exec.id, { kind: "no_transition", baseVersion: store.reopen(exec.id).cursor });
		applyAttempt(store, exec.id, { kind: "tool_progress", baseVersion: store.reopen(exec.id).cursor });
		const vBefore = store.reopen(exec.id).cursor;
		// CRASH: new process.
		const store2 = new ActStore(cwd, home);
		const pkt = recoverExecution(store2, exec.id)!;
		check("B: same durable identity after restart", pkt.executionId === exec.id);
		check("B: not auto-completed by crash (still running)", pkt.status === "running");
		check("B: committed version survived", pkt.version === vBefore);
		check("B: resumable", shouldContinue(pkt));
		const res = applyAttempt(store2, exec.id, { kind: "verified_completion", baseVersion: pkt.version, evidence: ["checks-passed: 1"] });
		check("B: resumed attempt completes VERIFIED", res?.status === "verified");
		check("B: completed execution does not rerun", !shouldContinue(recoverExecution(new ActStore(cwd, home), exec.id)));
	} finally { rmSync(home, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
	await partA();
	partB();
	console.error(`\nengine-harness-v1 smoke: ${pass} ok, ${fail} fail`);
	if (fail > 0) process.exit(1);
}
await main();
