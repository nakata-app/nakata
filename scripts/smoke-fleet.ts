#!/usr/bin/env bun
import { buildRegistry } from "../src/cli/registry-setup.ts";
// Smoke test: Fleet auto-orchestration with DeepSeek V4 Pro.
// Tests: router decomposition, parallel worker dispatch, programmatic merge, token tracking.
import { dispatchFleet } from "../src/director/fleet.ts";
import { createProvider, resolveProviderConfig } from "../src/provider/index.ts";

const goal = process.argv[2] || "Find error handling patterns in src/agent/engine.ts and src/tui2/shared/index.tsx";

console.log("╔══════════════════════════════════════════════╗");
console.log("║        FLEET SMOKE TEST, DeepSeek V4 Pro   ║");
console.log("╚══════════════════════════════════════════════╝");
console.log(`\nGoal: ${goal}`);
console.log("");

const providerConfig = resolveProviderConfig();
console.log(`Provider: ${providerConfig.type}`);
console.log(`Model: ${providerConfig.model}`);
console.log(`Max tokens: ${providerConfig.maxTokens}`);
console.log("");

const provider = createProvider(providerConfig);
const registry = buildRegistry();
const ctx = {
	cwd: process.cwd(),
	env: {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
		USER: process.env.USER ?? "",
		SHELL: process.env.SHELL ?? "",
		TMPDIR: process.env.TMPDIR ?? "/tmp",
	},
	readFileState: new Map(),
};

const t0 = Date.now();
console.log("Dispatching Fleet...\n");

const result = await dispatchFleet(goal, {
	provider,
	workerModel: providerConfig.model,
	maxTokens: providerConfig.maxTokens ?? 8192,
	baseRegistry: registry,
	baseCtx: ctx,
	signal: AbortSignal.timeout(300_000), // 5 min timeout
});

const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

console.log("═".repeat(50));
console.log("RESULT");
console.log("═".repeat(50));
console.log(`Workers dispatched: ${result.workers}`);
console.log(`Elapsed: ${elapsed}s`);
console.log(`Merger used model: ${result.mergerUsedModel}`);
console.log("");
console.log("Token breakdown:");
console.log(`  Router:  in=${result.tokens.router.input}  out=${result.tokens.router.output}`);
console.log(`  Workers: in=${result.tokens.workers.input} out=${result.tokens.workers.output}`);
console.log(`  Merger:  in=${result.tokens.merger.input}  out=${result.tokens.merger.output}`);
console.log(`  TOTAL:   in=${result.tokens.total.input}  out=${result.tokens.total.output}`);
console.log(`  Combined: ${result.tokens.total.input + result.tokens.total.output} tokens`);
console.log("");

// Worker details
for (const w of result.results) {
	const status = w.isError ? "❌" : w.confidence >= 70 ? "✅" : "⚠️";
	console.log(`  ${status} ${w.type} (conf=${w.confidence}%, tokens=${w.tokens.input}+${w.tokens.output})`);
	console.log(`     ${w.summary}`);
}
console.log("");
console.log("═".repeat(50));
console.log("MERGED REPORT");
console.log("═".repeat(50));
console.log(result.merged);
