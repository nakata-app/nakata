#!/usr/bin/env bun
/**
 * Normal Agent Execution Kernel V0 — realistic one-request acceptance smoke.
 *
 * Proves, against the REAL engine loop and the REAL EvolutionObserver-backed
 * completion gate (no hand-mocked gate), that a single user request continues
 * internally across nonterminal model stops until the runtime reaches a
 * legitimate terminal state — with NO user "continue" and NO Auto Mode.
 *
 * Scenario (one runQuery / runAgent execution):
 *   USER: "Inspect the fixture bug, fix it, and verify the fix."
 *   Attempt 1: read the fixture, then say "I found the issue. I'll update the
 *              affected file next." — NO tool call after.  ⇒ Execution RUNNING.
 *   Attempt 2: Edit the fixture, then say "The patch is applied. Next I'll run
 *              verification." — NO tool call after.        ⇒ Execution RUNNING.
 *   Attempt 3: run a required verification check that passes, give a final
 *              answer.                                       ⇒ Execution COMPLETED.
 * Exactly one terminal `done` (VERIFIED) is emitted to the user.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineEvent, runAgent } from "../src/agent/engine.ts";
import { createCompletionGate } from "../src/evolution/completion-gate.ts";
import { EvolutionObserver } from "../src/evolution/observer.ts";
import type { LLMProvider } from "../src/provider/provider.ts";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean): void {
	if (cond) { passed++; console.error(`  ok   ${name}`); }
	else { failed++; console.error(`  FAIL ${name}`); }
}

// Deterministic scripted provider: one entry per provider call (== per Attempt).
function scriptedProvider(
	turns: Array<Array<{ type: string; [k: string]: unknown }>>,
): { provider: LLMProvider; calls: () => number } {
	let index = 0;
	let calls = 0;
	const provider: LLMProvider = {
		type: "openai",
		model: "fixture",
		async *complete() {
			calls++;
			const events = turns[Math.min(index++, turns.length - 1)] ?? [];
			for (const ev of events)
				yield ev as never;
			yield { type: "done", stopReason: events.some(e => e.type === "tool_call") ? "tool_calls" : "stop" } as never;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
	return { provider, calls: () => calls };
}

async function main(): Promise<void> {
	const cwd = mkdtempSync(join(tmpdir(), "kernel-smoke-"));
	try {
		// Real git repo so observer evidence (mutation + verification) is genuine.
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "t@t"], { cwd });
		execFileSync("git", ["config", "user.name", "t"], { cwd });
		writeFileSync(join(cwd, "bug.txt"), "broken\n");
		execFileSync("git", ["add", "-A"], { cwd });
		execFileSync("git", ["commit", "-qm", "init"], { cwd });

		// An "Attempt" that the completion gate adjudicates is a NO-TOOL stop. Tool
		// turns are progress WITHIN the execution. The three nonterminal→terminal
		// Attempts (A1/A2/A3 no-tool stops) are interleaved with the tool turns that
		// perform the actual work, exactly as a real model/provider would emit them.
		const { provider, calls } = scriptedProvider([
			// (tool) inspect the fixture — read-only.
			[
				{ type: "text", content: "Let me inspect the fixture." },
				{ type: "tool_call", toolCall: { id: "t1", name: "Read", input: { path: "bug.txt" } } },
			],
			// ATTEMPT 1 stop: progress prose, NO tool. ⇒ Execution must stay RUNNING.
			[
				{ type: "text", content: "I found the problem. I'll continue by updating the affected modules." },
			],
			// (tool) apply the fix — real mutation.
			[
				{ type: "tool_call", toolCall: { id: "t2", name: "Edit", input: { path: "bug.txt" } } },
			],
			// ATTEMPT 2 stop: INTERMEDIATE completion + continuation, NO tool.
			// ⇒ Execution must stay RUNNING (this is the defect-1 case).
			[
				{ type: "text", content: "The patch is applied. Next I'll run verification." },
			],
			// (tool) run a required verification check, tagged so the observer records it.
			[
				{ type: "text", content: "Running verification." },
				{ type: "tool_call", toolCall: { id: "t3", name: "Bash", input: { command: "#check[id=verify scope=PROJECT] test -f bug.txt && echo ok" } } },
			],
			// ATTEMPT 3 stop: genuine final answer, NO tool, verification satisfied.
			// ⇒ Execution COMPLETED (VERIFIED).
			[
				{ type: "text", content: "Verification passed. The fixture bug is fixed." },
			],
		]);

		// Real observer-backed gate — the SAME wiring runQuery uses.
		const observer = new EvolutionObserver({
			sessionId: "kernel-smoke", cwd, model: "fixture",
			systemPrompt: "fixture", tools: [], messages: [],
		});
		const gate = createCompletionGate({
			maxCorrectiveRetries: 3,
			collect: async ({ stopReason }) => observer.collect(stopReason),
		});

		// Tools: Read is read-only; Edit actually mutates the file (real mutation
		// evidence); Bash returns success. executeTool mirrors what the runtime does.
		const executeTool = async (call: { name: string; input?: unknown }) => {
			if (call.name === "Edit") { writeFileSync(join(cwd, "bug.txt"), "fixed\n"); return { content: "edited" }; }
			if (call.name === "Read") return { content: "broken" };
			if (call.name === "Bash") return { content: "ok" };
			return { content: "" };
		};

		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider,
			systemPrompt: "fixture",
			model: "fixture",
			maxTokens: 10,
			tools: [],
			executeTool: executeTool as never,
			messages: [{ type: "user", content: "Inspect the fixture bug, fix it, and verify the fix." }],
			completionGate: gate,
		})) {
			observer.observe(ev); // same as runQuery: observer sees every engine event
			events.push(ev);
		}

		const dones = events.filter((e) => e.type === "done");
		const doneEvent = dones[0] as (EngineEvent & { outcome?: string }) | undefined;

		// The whole scenario ran inside ONE runAgent execution. Six provider calls =
		// 3 tool turns + 3 no-tool Attempt stops; the runtime drove all of it with NO
		// user 'continue' (messages only ever held the single user request).
		check("execution ran to completion in one request (6 provider calls)", calls() === 6);
		check("exactly ONE terminal done emitted", dones.length === 1);
		check("execution COMPLETED as VERIFIED (runtime-validated)", doneEvent?.outcome === "VERIFIED");
		// A real mutation happened and a required check ran → not a false success,
		// and neither Attempt-1 nor Attempt-2 nonterminal stop finalized early.
		check("no premature finalization on attempts 1 & 2", calls() === 6 && doneEvent?.outcome === "VERIFIED");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}

	console.error(`\nkernel acceptance smoke: ${passed} ok, ${failed} fail`);
	if (failed > 0) process.exit(1);
}

await main();
