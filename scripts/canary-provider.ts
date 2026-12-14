#!/usr/bin/env bun
import { performance } from "node:perf_hooks";
import { CANARY_MARKERS, resolveCanaryPolicy } from "../src/bench/canary-policy.ts";
import { cheapestModelForProvider, createProvider, resolveProviderConfig, smallFastModel } from "../src/provider/index.ts";
import { estimateCost } from "../src/session/usage.ts";

const policy = resolveCanaryPolicy();
if (!policy.enabled) {
	console.error("Live provider canary is disabled. Set SVELKA_LIVE_CANARY=1 to spend real provider tokens.");
	process.exit(2);
}

const primary = resolveProviderConfig();
const cheapest = cheapestModelForProvider(primary.type);
const model = policy.model ?? cheapest ?? smallFastModel(primary.model);
const config = resolveProviderConfig(model, { explicit: true });
if (!config.apiKey) {
	console.error(`No usable credential for canary provider ${config.type}/${config.model}.`);
	process.exit(2);
}

const provider = createProvider(config);
const results: Array<{
	marker: string;
	ok: boolean;
	latencyMs: number;
	inputTokens: number;
	outputTokens: number;
	estimatedUsd: number;
	error?: string;
}> = [];

for (const marker of CANARY_MARKERS.slice(0, policy.calls)) {
	const startedAt = performance.now();
	let text = "";
	let inputTokens = 0;
	let outputTokens = 0;
	let error = "";
	for await (const event of provider.complete({
		model: config.model,
		systemPrompt: "You are a deterministic canary. Follow the exact-output instruction and use no tools.",
		messages: [{ type: "user", content: `Reply with exactly ${marker} and nothing else.` }],
		tools: [],
		maxTokens: policy.maxOutputTokens,
	})) {
		if (event.type === "text" && event.content) text += event.content;
		if (event.type === "done" && event.usage) {
			inputTokens += event.usage.input;
			outputTokens += event.usage.output;
		}
		if (event.type === "error") {
			error = event.error ?? "provider error";
			break;
		}
	}
	const normalized = text.trim();
	results.push({
		marker,
		ok: !error && normalized === marker,
		latencyMs: performance.now() - startedAt,
		inputTokens,
		outputTokens,
		estimatedUsd: estimateCost(config.type, config.model, inputTokens, outputTokens),
		...(error ? { error } : {}),
	});
	if (error) break;
}

const report = {
	measurement: "live-provider-canary",
	provider: config.type,
	model: config.model,
	hardBudget: { maxCalls: policy.calls, maxOutputTokensPerCall: policy.maxOutputTokens, tools: 0 },
	results,
	totalEstimatedUsd: results.reduce((sum, result) => sum + result.estimatedUsd, 0),
	pass: results.length === policy.calls && results.every(result => result.ok),
};

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.pass) process.exitCode = 1;
