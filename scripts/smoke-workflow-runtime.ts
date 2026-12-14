#!/usr/bin/env bun

// Smoke test: Workflow runtime per-agent features. Locks the three additions
// on top of the base runtime, all via a mock provider (hermetic, no network):
//   1. {model}        per-agent model override falls through to deps.model
//   2. {instructions} persona/system prompt is injected into the worker prompt
//   3. resume cache   a seeded cache replays a completed agent at ~0 tokens
//                     (the core of resumeFromRunId; the runId file is thin glue)

import { buildRegistry } from "../src/cli/registry-setup.ts";
import { createRuntime, type RuntimeDeps } from "../src/director/runtime.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

// Mock provider that records the model + systemPrompt of the last request and
// yields a fixed body. `seen` lets the test assert what the runtime routed.
function acceptedEvidence(summary: string): string {
	return `${summary}\nSVELKA_EVIDENCE: ${JSON.stringify({ summary, claims: [{ claim: "Fixture observation", evidence: ["fixture.ts:1"] }], verification: ["Scripted fixture observation"], uncertainties: [], verdict: "pass" })}`;
}

function recordingProvider(body: string, seen: { model?: string; systemPrompt?: string }): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete(request: { model?: string; systemPrompt?: string }) {
			seen.model = request?.model;
			seen.systemPrompt = request?.systemPrompt;
			yield { type: "text", content: acceptedEvidence(body) };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["test"]; },
	} as unknown as LLMProvider;
}

function deps(provider: LLMProvider): RuntimeDeps {
	return {
		provider,
		model: "default-model",
		maxTokens: 100,
		baseRegistry: buildRegistry(),
		baseCtx: { cwd: "/tmp", env: {}, readFileState: new Map() } as ToolContext,
	};
}

async function main(): Promise<void> {
	// ── 1. Per-agent model override ────────────────────────────────────────────
	{
		const seen: { model?: string } = {};
		const rt = createRuntime(deps(recordingProvider("ok", seen)));
		await rt.agent("do a thing", { model: "cheap-model" });
		check("model: opts.model routes to provider", seen.model === "cheap-model");

		const seen2: { model?: string } = {};
		const rt2 = createRuntime(deps(recordingProvider("ok", seen2)));
		await rt2.agent("do a thing");
		check("model: unset falls back to deps.model", seen2.model === "default-model");
	}

	// ── 2. Persona instructions injection ──────────────────────────────────────
	{
		const seen: { systemPrompt?: string } = {};
		const rt = createRuntime(deps(recordingProvider("ok", seen)));
		await rt.agent("review this", { instructions: "PERSONA_MARKER_42 you are a security reviewer" });
		check("instructions: injected into worker prompt", !!seen.systemPrompt?.includes("PERSONA_MARKER_42"));

		const seen2: { systemPrompt?: string } = {};
		const rt2 = createRuntime(deps(recordingProvider("ok", seen2)));
		await rt2.agent("review this");
		check("instructions: absent when unset", !seen2.systemPrompt?.includes("PERSONA_MARKER_42"));
	}

	// ── 3. Resume cache replay (core of resumeFromRunId) ───────────────────────
	{
		const cache = new Map<string, string>();

		// First run: provider yields "FIRST", populates the shared cache.
		const rt1 = createRuntime(deps(recordingProvider("FIRST", {})), undefined, undefined, cache);
		const r1 = await rt1.agent("identical task", { label: "worker", phase: "P" });
		check("cache: first run returns live output", r1 === acceptedEvidence("FIRST"));
		check("cache: first run populated 1 entry", cache.size === 1);

		// Second run: SAME prompt/label/phase, but provider would yield "SECOND".
		// If replay works, the cached "FIRST" is returned and SECOND never runs.
		const seen2: { model?: string } = {};
		const rt2 = createRuntime(deps(recordingProvider("SECOND", seen2)), undefined, undefined, cache);
		const r2 = await rt2.agent("identical task", { label: "worker", phase: "P" });
		check("cache: identical re-run replays cached output", r2 === acceptedEvidence("FIRST"));
		check("cache: replay did NOT call provider (0 tokens)", seen2.model === undefined);
		check("cache: replay recorded 0 output tokens", rt2.finish(r2).tokens.output === 0);

		// An EDITED agent (different prompt) misses the cache and runs live.
		const seen3: { model?: string } = {};
		const rt3 = createRuntime(deps(recordingProvider("THIRD", seen3)), undefined, undefined, cache);
		const r3 = await rt3.agent("EDITED task", { label: "worker", phase: "P" });
		check("cache: edited agent misses cache, runs live", r3 === acceptedEvidence("THIRD") && seen3.model === "default-model");
		check("cache: edited agent added a new entry", cache.size === 2);
	}

	console.error(`\nsmoke-workflow-runtime: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
