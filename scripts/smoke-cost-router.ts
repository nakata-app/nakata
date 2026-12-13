#!/usr/bin/env bun

// Smoke test for src/cost-router/*: pricing table, model selection, cost tracking.
// Hermetic — no network, no filesystem (cost tracker uses in-memory module state).

import {
	formatCostBar,
	getSessionCostSummary,
	initCostTracker,
	recordModelCall,
	resetCostTracker,
} from "../src/cost-router/index.ts";
import {
	estimateModelCost,
	formatCost,
	formatTokens,
	lookupModelPrice,
	modelTier,
} from "../src/cost-router/pricing.ts";
import {
	baselineModelCost,
	COST_BASELINE_LABEL,
	estimateTaskProfile,
	formatCostComparison,
	pickCheapestAdequate,
} from "../src/cost-router/router.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}
function checkEq(name: string, got: unknown, expected: unknown): void {
	check(`${name}: got=${JSON.stringify(got)}`, got === expected);
}

function main(): void {
	// ── pricing.ts: lookupModelPrice ────────────────────────────────────────
	{
		const p = lookupModelPrice("deepseek-v4-pro");
		check("deepseek-v4-pro found", p !== undefined);
		checkEq("deepseek-v4-pro input", p!.input, 0.435);
		checkEq("deepseek-v4-pro output", p!.output, 0.9);
		checkEq("deepseek-v4-pro provider", p!.provider, "deepseek");
	}
	{
		const p = lookupModelPrice("deepseek-v4.1-flash");
		check("deepseek-v4.1-flash found", p !== undefined);
		checkEq("deepseek-v4.1-flash input", p!.input, 0.3);
	}
	{
		const p = lookupModelPrice("claude-sonnet-5");
		check("claude-sonnet-5 found", p !== undefined);
		checkEq("claude-sonnet-5 input", p!.input, 3.0);
	}
	{
		const p = lookupModelPrice("claude-haiku-4-5-20251001");
		check("claude-haiku-4-5-20251001 found", p !== undefined);
		checkEq("haiku input", p!.input, 0.25);
	}
	{
		const p = lookupModelPrice("gpt-5.4-nano");
		check("gpt-5.4-nano found", p !== undefined);
		checkEq("nano output", p!.output, 0.2);
	}
	{
		const p = lookupModelPrice("gemini-3.6-flash");
		check("gemini-3.6-flash found", p !== undefined);
		checkEq("gemini input", p!.input, 0.15);
	}
	{
		const p = lookupModelPrice("nonexistent-model");
		check("nonexistent model returns undefined", p === undefined);
	}


	// ── pricing.ts: estimateModelCost ───────────────────────────────────────
	{
		const c = estimateModelCost("deepseek-v4-pro", 1_000_000, 500_000);
		// 1M input * $0.435/M = $0.435, 500K output * $0.9/M = $0.45 → $0.885
		checkEq("deepseek-v4-pro cost 1M+500K", c, 0.435 + 0.45);
	}

	{
		const c = estimateModelCost("unknown-model", 1000, 500);
		checkEq("unknown model cost", c, 0);
	}

	// ── pricing.ts: formatCost ──────────────────────────────────────────────
	checkEq("formatCost 0", formatCost(0), "free");
	checkEq("formatCost 0.0005", formatCost(0.0005), "<$0.001");
	checkEq("formatCost 0.005", formatCost(0.005), "$0.0050");
	checkEq("formatCost 0.05", formatCost(0.05), "$0.050");
	checkEq("formatCost 0.5", formatCost(0.5), "$0.50");
	checkEq("formatCost 5", formatCost(5), "$5.00");

	// ── pricing.ts: modelTier ──────────────────────────────────────────────
	checkEq("tier free", modelTier({ provider: "free-test", input: 0, output: 0 }), "free");
	checkEq("tier cheap", modelTier({ provider: "ds", input: 0.09, output: 0.18 }), "cheap");
	checkEq("tier mid", modelTier({ provider: "ds", input: 0.4, output: 1.6 }), "mid");
	checkEq("tier premium", modelTier({ provider: "ant", input: 15, output: 75 }), "premium");
	checkEq("tier undefined", modelTier(undefined), "mid");

	// ── pricing.ts: formatTokens ────────────────────────────────────────────
	checkEq("formatTokens 500", formatTokens(500), "500");
	checkEq("formatTokens 1500", formatTokens(1500), "1.5K");
	checkEq("formatTokens 1500000", formatTokens(1_500_000), "1.50M");

	// ── router.ts: pickCheapestAdequate ─────────────────────────────────────
	{
		// Simple task (low tokens, no tools) → should pick cheapest adequate
		const profile = estimateTaskProfile(1000, 0, "chat");
		const result = pickCheapestAdequate(profile, [
			"deepseek-v4-pro",
			"deepseek-v4-flash",
			"gpt-5.4-nano",
		]);
		check("simple task picks a model", result !== null);
		checkEq("simple task picks cheapest", result!.model, "gpt-5.4-nano");
		checkEq("simple task reason", result!.reason, "cheapest adequate");
	}
	{
		// Empty list → null
		const result = pickCheapestAdequate(estimateTaskProfile(100, 1, "chat"), []);
		check("empty model list returns null", result === null);
	}
	{
		// Heavy tool task → free models are inadequate, picks cheapest capable
		const profile = estimateTaskProfile(5000, 0, "tool-heavy");
		const result = pickCheapestAdequate(profile, [
			"nvidia/nemotron-3-ultra-550b-a55b:free",
			"deepseek-v4.1-flash",
		]);
		check("heavy tools task picks non-free", result !== null);
		checkEq("heavy tools selected model", result!.model, "deepseek-v4.1-flash");
	}
	{
		// Vision task → vision-blocklisted providers excluded
		const profile = estimateTaskProfile(3000, 0, "vision");
		const result = pickCheapestAdequate(profile, [
			"deepseek-v4.1-flash",
			"gpt-5.4-nano",
		]);
		check("vision task picks vision-capable model", result !== null);
		checkEq("vision selected model", result!.model, "gpt-5.4-nano");
	}
	{
		// Fallback: when no model is adequate, picks cheapest available
		const profile = estimateTaskProfile(100, 0, "chat"); // simple task → only cheap
		const result = pickCheapestAdequate(profile, ["claude-opus-4-8"]);
		check("fallback picks something", result !== null);
		checkEq("fallback picks the only option", result!.model, "claude-opus-4-8");
		checkEq("fallback reason", result!.reason, "fallback (no adequate found, picked cheapest)");
	}

	// ── router.ts: formatCostComparison ─────────────────────────────────────
	{
		const s = formatCostComparison(0.005, 1000, 500, "Flash");
		check("comparison mentions model label", s.includes("Flash"));
		// The comparison must name the BASELINE MODEL, never a competing product.
	check("comparison names the baseline model", s.includes(COST_BASELINE_LABEL));
	check("comparison leaks no competitor product name", !/claude\s*code/i.test(s));
	}
	{
		const s = formatCostComparison(0, 100, 50, "Free");
		check("free cost comparison", s.startsWith("free"));
	}

	// ── router.ts: baselineModelCost ───────────────────────────────────────────
	{
		const cc = baselineModelCost(1_000_000, 500_000);
		checkEq("claude code cost 1M+500K", cc, 3.0 + 7.5);
	}

	// ── index.ts: cost tracker lifecycle ────────────────────────────────────
	resetCostTracker();
	{
		const s = getSessionCostSummary();
		check("empty tracker has zero calls", s.calls.length === 0);
		checkEq("empty tracker total", s.totalUsd, 0);
	}
	{
		initCostTracker("/tmp/test", "sess-1");
		recordModelCall("deepseek-v4.1-flash", "deepseek", 1_000_000, 500_000);
		const s = getSessionCostSummary();
		check("tracker recorded 1 call", s.calls.length === 1);
		check("tracker has positive total", s.totalUsd > 0);
		checkEq("tracker input tokens", s.totalInput, 1_000_000);
		checkEq("tracker output tokens", s.totalOutput, 500_000);
	}
	{
		recordModelCall("deepseek-v4-pro", "deepseek", 500_000, 200_000);
		const s = getSessionCostSummary();
		check("tracker recorded 2 calls", s.calls.length === 2);
		check("cc equivalent > actual", s.claudeCodeEquivalent > s.totalUsd);
	}
	{
		const bar = formatCostBar();
		check("cost bar is non-empty", bar.length > 0);
		check("cost bar shows dollar sign", bar.includes("$"));
		check("cost bar shows last model name", bar.includes("deepseek-v4-pro"));
	}
	{
		resetCostTracker();
		const s = getSessionCostSummary();
		check("reset empties tracker", s.calls.length === 0);
	}

	console.error(`\nsmoke-cost-router: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
