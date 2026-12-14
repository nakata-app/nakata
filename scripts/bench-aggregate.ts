#!/usr/bin/env bun

// Re-score stored harness runs WITHOUT re-running anything (the general-harness
// equivalent of the red-team aggregate.py). Reads cli-harness-results/*/summary.json,
// normalizes every row into one uniform record, and prints a pass-rate /
// cost / token leaderboard with a Wilson 95% interval. Spends zero provider calls.
//
// Usage:
//   bun run scripts/bench-aggregate.ts                      # group by harness+model
//   bun run scripts/bench-aggregate.ts --by harness         # or: model | task | harness-model
//   bun run scripts/bench-aggregate.ts --dir other-results  # alternate results root
//   bun run scripts/bench-aggregate.ts --json               # machine-readable
//
// Env:
//   CLI_HARNESS_OUT   results root (default ./cli-harness-results)

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	aggregateBenchRuns,
	type BenchAggregate,
	type BenchRunRecord,
	importCliHarnessSummary,
} from "../src/bench/aggregate.ts";

function arg(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

function collectSummaries(root: string): string[] {
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const entry of entries) {
		const dir = join(root, entry);
		try {
			if (!statSync(dir).isDirectory()) continue;
		} catch {
			continue;
		}
		const summary = join(dir, "summary.json");
		try {
			if (statSync(summary).isFile()) files.push(summary);
		} catch {
			/* no summary in this run directory */
		}
	}
	return files;
}

function loadRecords(root: string): BenchRunRecord[] {
	const records: BenchRunRecord[] = [];
	for (const file of collectSummaries(root)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		records.push(...importCliHarnessSummary(parsed));
	}
	return records;
}

function keyFor(by: string): (record: BenchRunRecord) => string {
	switch (by) {
		case "harness":
			return (r) => r.harness;
		case "model":
			return (r) => r.model ?? "(unknown model)";
		case "task":
			return (r) => r.task;
		default:
			return (r) => `${r.harness} / ${r.model ?? "(unknown model)"}`;
	}
}

function pct(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

function money(value: number | null): string {
	return value === null ? "—" : `$${value.toFixed(4)}`;
}

function intOrDash(value: number | null): string {
	return value === null ? "—" : Math.round(value).toString();
}

function printTable(rows: BenchAggregate[]): void {
	const header = ["group", "n", "pass", "pass%", "wilson95", "cost/pass", "mean$", "in~", "out~"];
	const lines = rows.map((r) => [
		r.group,
		String(r.n),
		String(r.passed),
		pct(r.passRate),
		`${pct(r.wilson95.lo)}–${pct(r.wilson95.hi)}`,
		money(r.costPerPass),
		money(r.meanCostUsd),
		intOrDash(r.meanInputTokens),
		intOrDash(r.meanOutputTokens),
	]);
	const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i]!.length)));
	const fmt = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
	console.log(fmt(header));
	console.log(widths.map((w) => "-".repeat(w)).join("  "));
	for (const line of lines) console.log(fmt(line));
}

const root = arg("--dir") ?? process.env.CLI_HARNESS_OUT ?? "./cli-harness-results";
const by = arg("--by") ?? "harness-model";
const records = loadRecords(root);
const aggregates = aggregateBenchRuns(records, keyFor(by));

if (process.argv.includes("--json")) {
	console.log(JSON.stringify({ root, by, runs: records.length, groups: aggregates }, null, 2));
} else if (records.length === 0) {
	console.log(`No harness run records found under ${root}. Run \`bun run harness\` first.`);
} else {
	console.log(`${records.length} stored run rows from ${root}, grouped by ${by}:\n`);
	printTable(aggregates);
}
