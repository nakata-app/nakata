#!/usr/bin/env bun
// CI ratchet guard for Nakata:
//   1. Tool-schema byte/token & declaration fingerprint budget across all 5
//      built-in profiles (scout, minimal, lean, interactive, full).
//   2. Native binary cold-start latency (`--version`) ratchet against
//      architecture/perf-baseline.json.
//
// Usage:
//   bun run scripts/ratchet-guard.ts --check-tools
//   bun run scripts/ratchet-guard.ts --update-tools
//   bun run scripts/ratchet-guard.ts --check-perf [--bin ~/bin/nakata]
//   bun run scripts/ratchet-guard.ts --update-perf [--bin ~/bin/nakata]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	buildRegistry,
	resolveToolProfileNames,
	TOOL_PROFILE_NAMES,
} from "../src/cli/registry-setup.ts";
import {
	checkToolSchemaBudget,
	measureToolDefinitions,
	type ToolProfileMeasurement,
	type ToolSchemaBudgetBaseline,
} from "../src/tools/schema-budget.ts";

const ROOT = resolve(import.meta.dir, "..");
const TOOL_BASELINE_PATH = join(ROOT, "architecture", "tool-schema-budget.json");
const PERF_BASELINE_PATH = join(ROOT, "architecture", "perf-baseline.json");

interface PerfBaseline {
	schemaVersion: 1;
	thresholdPct: number;
	minSlackMs: number;
	runs: number;
	warmup: number;
	entries: {
		id: string;
		label: string;
		metric: "cold-start-ms";
		valueMs: number;
		recordedAt: string;
		platform: string;
	}[];
}

function measureAllToolProfiles(): Record<string, ToolProfileMeasurement> {
	const reg = buildRegistry();
	const measured: Record<string, ToolProfileMeasurement> = {};
	for (const profile of TOOL_PROFILE_NAMES) {
		const names = resolveToolProfileNames(profile);
		if (names === null) {
			reg.clearVisible();
		} else {
			reg.setVisible(names);
		}
		measured[profile] = measureToolDefinitions(reg.toVisibleDefinitions());
	}
	return measured;
}

function resolveBinaryPath(args: string[]): string {
	const idx = args.indexOf("--bin");
	if (idx !== -1 && args[idx + 1]) return resolve(args[idx + 1]!);
	const candidates = [
		join(ROOT, "dist", "nakata"),
		join(homedir(), "bin", "nakata"),
	];
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	throw new Error("No compiled nakata binary found. Pass --bin <path> or run `bun run build`.");
}

function measureBinaryColdStartMs(binPath: string, runs = 5, warmup = 1): { medianMs: number; samplesMs: number[] } {
	for (let i = 0; i < warmup; i += 1) {
		const r = spawnSync(binPath, ["--version"], { encoding: "utf8" });
		if (r.status !== 0) {
			throw new Error(`Warmup failed for ${binPath} --version: ${r.stderr || r.stdout}`);
		}
	}
	const samplesMs: number[] = [];
	for (let i = 0; i < runs; i += 1) {
		const t0 = performance.now();
		const r = spawnSync(binPath, ["--version"], { encoding: "utf8" });
		const elapsed = performance.now() - t0;
		if (r.status !== 0) {
			throw new Error(`Run ${i + 1} failed for ${binPath} --version: ${r.stderr || r.stdout}`);
		}
		samplesMs.push(Math.round(elapsed * 10) / 10);
	}
	const sorted = [...samplesMs].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const medianMs = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
	return { medianMs: Math.round(medianMs * 10) / 10, samplesMs };
}

function main(): void {
	const args = process.argv.slice(2);
	const updateTools = args.includes("--update-tools");
	const checkTools = args.includes("--check-tools") || (!updateTools && !args.includes("--check-perf") && !args.includes("--update-perf"));
	const updatePerf = args.includes("--update-perf");
	const checkPerf = args.includes("--check-perf");

	if (updateTools) {
		const measured = measureAllToolProfiles();
		const baseline: ToolSchemaBudgetBaseline = {
			schemaVersion: 1,
			estimator: "utf8-bytes/3.6",
			maxGrowthPct: 10,
			profiles: measured,
		};
		mkdirSync(dirname(TOOL_BASELINE_PATH), { recursive: true });
		writeFileSync(TOOL_BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
		console.log(`[ratchet] Updated ${TOOL_BASELINE_PATH}`);
		for (const [k, m] of Object.entries(measured)) {
			console.log(`  ${k.padEnd(12)} tools=${String(m.count).padStart(3)}  bytes=${String(m.wireBytes).padStart(7)}  ~tokens=${String(m.estimatedTokens).padStart(6)}  sha=${m.fingerprint.slice(0, 12)}`);
		}
	}

	if (checkTools) {
		if (!existsSync(TOOL_BASELINE_PATH)) {
			console.error(`[ratchet] Missing baseline: ${TOOL_BASELINE_PATH}. Run \`bun run ratchet:update\`.`);
			process.exit(1);
		}
		const baseline = JSON.parse(readFileSync(TOOL_BASELINE_PATH, "utf8")) as ToolSchemaBudgetBaseline;
		const measured = measureAllToolProfiles();
		const res = checkToolSchemaBudget(measured, baseline);
		for (const [k, m] of Object.entries(measured)) {
			const b = baseline.profiles[k];
			const delta = b ? m.wireBytes - b.wireBytes : 0;
			const sign = delta >= 0 ? "+" : "";
			console.log(`  ${k.padEnd(12)} tools=${String(m.count).padStart(3)}  bytes=${String(m.wireBytes).padStart(7)} (${sign}${delta})  ~tokens=${String(m.estimatedTokens).padStart(6)}`);
		}
		if (!res.ok) {
			for (const v of res.violations) {
				console.error(`[ratchet:FAIL] ${v.detail}`);
			}
			process.exit(1);
		}
		console.log("[ratchet] Tool-schema budget check PASS.");
	}

	if (updatePerf) {
		const bin = resolveBinaryPath(args);
		const { medianMs, samplesMs } = measureBinaryColdStartMs(bin, 5, 1);
		const baseline: PerfBaseline = {
			schemaVersion: 1,
			thresholdPct: 35,
			minSlackMs: 25,
			runs: 5,
			warmup: 1,
			entries: [
				{
					id: "cli.cold-start",
					label: "nakata --version native binary cold start",
					metric: "cold-start-ms",
					valueMs: medianMs,
					recordedAt: new Date().toISOString(),
					platform: `${platform()}/${arch()}`,
				},
			],
		};
		mkdirSync(dirname(PERF_BASELINE_PATH), { recursive: true });
		writeFileSync(PERF_BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
		console.log(`[ratchet] Updated ${PERF_BASELINE_PATH}: median=${medianMs}ms samples=[${samplesMs.join(", ")}]`);
	}

	if (checkPerf) {
		if (!existsSync(PERF_BASELINE_PATH)) {
			console.error(`[ratchet] Missing perf baseline: ${PERF_BASELINE_PATH}.`);
			process.exit(1);
		}
		const baseline = JSON.parse(readFileSync(PERF_BASELINE_PATH, "utf8")) as PerfBaseline;
		const bin = resolveBinaryPath(args);
		const entry = baseline.entries.find((e) => e.id === "cli.cold-start");
		if (!entry) throw new Error("Missing cli.cold-start entry in perf-baseline.json");
		const { medianMs, samplesMs } = measureBinaryColdStartMs(bin, baseline.runs, baseline.warmup);
		const ceilingMs = Math.round(
			Math.max(entry.valueMs * (1 + baseline.thresholdPct / 100), entry.valueMs + baseline.minSlackMs) * 10,
		) / 10;
		console.log(`[ratchet] cli.cold-start median=${medianMs}ms (baseline=${entry.valueMs}ms, ceiling=${ceilingMs}ms, samples=[${samplesMs.join(", ")}])`);
		if (medianMs > ceilingMs) {
			console.error(`[ratchet:FAIL] Cold start regressed: ${medianMs}ms > ${ceilingMs}ms`);
			process.exit(1);
		}
		console.log("[ratchet] Cold-start perf check PASS.");
	}
}

main();
