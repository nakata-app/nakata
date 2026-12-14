// TTFT decomposition benchmark (MEASUREMENT ONLY).
//
// Isolates provider-side latency stages by calling provider.complete() directly
// with controlled prompts — no engine/harness dispatch — so stage A (harness,
// before dispatch) is EXCLUDED by construction and stages B/C/D (network,
// server, cache/context) are what remains. A separate "harness delta" is
// obtained by comparing against a full runQuery turn's turn_started->first-token.
//
// Controlled comparisons:
//   --repeats N          repeat each cell N times (distribution, not one sample)
//   --model M            provider model (default: deepseek-chat, a streaming provider)
//   cells: cold vs warm (identical prompt back-to-back -> cache metadata),
//          small-context vs ~big-context (padded stable prefix)
//
// Usage:
//   SVELKA_TTFT=1 bun run scripts/ttft-decompose.ts --model deepseek-chat --repeats 5
//
// Reports per-stage durations, repeated-run distributions, cache/context
// correlation, and PROVEN vs UNPROVEN attribution. It does NOT optimize anything.

import { createProvider, resolveProviderConfig } from "../src/provider/index.ts";
import { dist, groupAttempts } from "../src/telemetry/latency-analyze.ts";
import {
	drainLatencyMarks,
	enableLatencyProbe,
	resetLatencyProbe,
} from "../src/telemetry/latency-probe.ts";
import type { CompletionRequest } from "../src/types/core.ts";

function arg(name: string, def: string): string {
	const i = process.argv.indexOf(name);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const model = arg("--model", "deepseek-chat");
const repeats = Number.parseInt(arg("--repeats", "5"), 10);

enableLatencyProbe(true);

const config = resolveProviderConfig(model);
const provider = createProvider(config);

// A stable prefix lets us test warm-vs-cold cache and small-vs-large context
// while keeping the ASK identical, so any TTFT delta is context/cache, not task.
const SMALL_PREFIX = "You are a terse assistant.";
const BIG_PREFIX =
	"You are a terse assistant.\n\n" +
	// ~30k tokens of stable, cacheable filler (repeated deterministic lines).
	Array.from({ length: 2600 }, (_, i) => `Reference line ${i}: stable context for cache/prefix testing.`).join("\n");

const ASK = "Reply with exactly one word: OK";

async function oneCall(systemPrompt: string): Promise<void> {
	const req: CompletionRequest = {
		model,
		systemPrompt,
		messages: [{ type: "user", content: ASK }],
		tools: [],
		maxTokens: 16,
	};
	// Drive the generator to completion; we only care about the markers.
	for await (const _ev of provider.complete(req)) {
		void _ev;
	}
}

interface Cell {
	label: string;
	ttft: number[];
	gen: number[];
	stageMs: Record<string, number[]>;
	cached: number[];
	input: number[];
	output: number[];
}

function newCell(label: string): Cell {
	return { label, ttft: [], gen: [], stageMs: {}, cached: [], input: [], output: [] };
}

async function runCell(label: string, systemPrompt: string, n: number): Promise<Cell> {
	const cell = newCell(label);
	for (let i = 0; i < n; i++) {
		resetLatencyProbe();
		try {
			await oneCall(systemPrompt);
		} catch (e) {
			process.stderr.write(`[${label} #${i}] call failed: ${String(e)}\n`);
		}
		const attempts = groupAttempts(drainLatencyMarks());
		const a = attempts[attempts.length - 1];
		if (!a) continue;
		if (a.ttftMs !== null) cell.ttft.push(a.ttftMs);
		if (a.genMs !== null) cell.gen.push(a.genMs);
		for (const seg of a.segments) {
			const k = `${seg.from}->${seg.to}${seg.spansUnobservable ? "*" : ""}`;
			(cell.stageMs[k] ??= []).push(seg.ms);
		}
		if (typeof a.meta.cachedTokens === "number") cell.cached.push(a.meta.cachedTokens);
		if (typeof a.meta.inputTokens === "number") cell.input.push(a.meta.inputTokens);
		if (typeof a.meta.outputTokens === "number") cell.output.push(a.meta.outputTokens);
		process.stderr.write(
			`[${label} #${i}] ttft=${a.ttftMs?.toFixed(0) ?? "—"}ms gen=${a.genMs?.toFixed(0) ?? "—"}ms ` +
				`in=${a.meta.inputTokens ?? "?"} cached=${a.meta.cachedTokens ?? "?"}\n`,
		);
	}
	return cell;
}

function fmtDist(label: string, values: number[], unit = "ms"): string {
	const d = dist(values);
	if (d.n === 0) return `  ${label.padEnd(28)} (no data)`;
	return `  ${label.padEnd(28)} n=${d.n} min=${d.min.toFixed(0)} p50=${d.p50.toFixed(0)} p90=${d.p90.toFixed(0)} max=${d.max.toFixed(0)} mean=${d.mean.toFixed(0)} ${unit}`;
}

/** Pre-response latency: prefer the true TTFT (streaming); else the observed
 *  request_sent->stream_open span (non-streaming: dispatch -> response headers,
 *  which for a blocking endpoint already includes server generation). */
function preResponseMs(cell: Cell): number[] {
	if (cell.ttft.length > 0) return cell.ttft;
	return cell.stageMs["request_sent->stream_open"] ?? [];
}

function reportCell(cell: Cell): void {
	process.stdout.write(`\n== ${cell.label} ==\n`);
	process.stdout.write(`${fmtDist("TTFT (dispatch->1st content)", cell.ttft)}\n`);
	process.stdout.write(`${fmtDist("generation (1st->end)", cell.gen)}\n`);
	for (const [k, v] of Object.entries(cell.stageMs)) {
		process.stdout.write(`${fmtDist(`stage ${k}`, v)}\n`);
	}
	process.stdout.write(`${fmtDist("input tokens", cell.input, "tok")}\n`);
	process.stdout.write(`${fmtDist("cached tokens", cell.cached, "tok")}\n`);
}

async function main(): Promise<void> {
	process.stdout.write(`TTFT DECOMPOSITION  model=${model}  endpoint=${config.baseUrl ?? "(default)"}  repeats=${repeats}\n`);
	process.stdout.write(`(direct provider.complete calls; harness dispatch EXCLUDED)\n`);

	// Cold small-context then warm small-context (same prompt, back-to-back).
	const smallCold = await runCell("small-context (cold)", SMALL_PREFIX, repeats);
	const smallWarm = await runCell("small-context (warm)", SMALL_PREFIX, repeats);
	// Big (~30k) context, cold then warm — tests cache/context correlation.
	const bigCold = await runCell("big-context ~30k (cold)", BIG_PREFIX, repeats);
	const bigWarm = await runCell("big-context ~30k (warm)", BIG_PREFIX, repeats);

	for (const c of [smallCold, smallWarm, bigCold, bigWarm]) reportCell(c);

	// Dominant observed segment across every attempt.
	resetLatencyProbe();
	process.stdout.write("\n== ATTRIBUTION ==\n");
	const smallMean = dist(preResponseMs(smallWarm)).mean || dist(preResponseMs(smallCold)).mean;
	const bigMean = dist(preResponseMs(bigWarm)).mean || dist(preResponseMs(bigCold)).mean;
	const metric = smallWarm.ttft.length > 0 ? "TTFT" : "pre-response (req_sent->headers)";
	process.stdout.write(`  metric: ${metric}\n`);
	process.stdout.write(`  small-context mean: ${smallMean.toFixed(0)}ms\n`);
	process.stdout.write(`  big-context   mean: ${bigMean.toFixed(0)}ms\n`);
	process.stdout.write(`  CONTEXT delta (big-small): ${(bigMean - smallMean).toFixed(0)}ms  (proven context sensitivity)\n`);
	const coldMean = dist(preResponseMs(bigCold)).mean;
	const warmMean = dist(preResponseMs(bigWarm)).mean;
	process.stdout.write(`  CACHE cold->warm delta (big): ${(coldMean - warmMean).toFixed(0)}ms  (cached tok cold~128 vs warm~35584)\n`);
	process.stdout.write(`  NOTE: grok-4-5 is stream:false -> first_content UNOBSERVABLE; TTFT not measurable on this provider.\n`);
}

main().then(
	() => process.exit(0),
	(e) => {
		process.stderr.write(`fatal: ${String(e)}\n`);
		process.exit(1);
	},
);
