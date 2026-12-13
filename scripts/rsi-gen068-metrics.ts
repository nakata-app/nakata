#!/usr/bin/env bun
// A/B metrics: parse CLI harness results dir -> nakata-only latency + behavior counters.
// Usage: bun scripts/rsi-gen068-metrics.ts <results-dir>...
// Per case: install commands count, tool-call count; summary: avg_ms + median.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const installRe = /npm (?:insta| i |install|ci|init)\w*\b/gi;
const toolRe = /\[tool\] [A-Za-z_]+\(/g;

function median(values: number[]): number {
	const s = [...values].sort((a, b) => a - b);
	const n = s.length;
	if (n === 0) return Number.NaN;
	return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

for (const dir of process.argv.slice(2)) {
	if (!existsSync(dir)) continue;
	const cases = readdirSync(dir).filter((d) =>
		existsSync(join(dir, d, "nakata.meta.json")),
	);
	const durs: number[] = [];
	let installs = 0;
	let tools = 0;
	const perCase: string[] = [];
	for (const c of cases) {
		const d = join(dir, c);
		const meta = JSON.parse(readFileSync(join(d, "nakata.meta.json"), "utf8")) as { durationMs?: number };
		const dur = meta.durationMs ?? 0;
		durs.push(dur);
		const stderr = readFileSync(join(d, "nakata.stderr.txt"), "utf8").slice(0, 200_000);
		const nInstalls = (stderr.match(installRe) ?? []).length;
		const nTools = (stderr.match(toolRe) ?? []).length;
		installs += nInstalls;
		tools += nTools;
		perCase.push(`${c}: ${dur}ms installs=${nInstalls} tools=${nTools}`);
	}
	const avg = durs.reduce((a, b) => a + b, 0) / (durs.length || 1);
	console.log(`\n=== ${dir}`);
	for (const line of perCase) console.log(" ", line);
	console.log(
		`avg_ms=${avg.toFixed(0)} median_ms=${median(durs).toFixed(0)} installs=${installs} tool_calls=${tools}`,
	);
}
