#!/usr/bin/env bun
/**
 * Canonical Nakata-CLI RSI Scorecard (zero model spend, deterministic + 5x median timings).
 * Emits one JSON report to stdout (and optionally writes --out <path>).
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

const cwd = process.cwd();

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function measureCmdMedianMs(cmd: string, args: string[], runs = 5): { runs: number[]; medianMs: number } {
	const times: number[] = [];
	for (let i = 0; i < runs; i++) {
		const t0 = performance.now();
		execFileSync(cmd, args, { cwd, stdio: "ignore" });
		times.push(Number((performance.now() - t0).toFixed(2)));
	}
	return { runs: times, medianMs: Number(median(times).toFixed(2)) };
}

function runGate(cmd: string, args: string[]): { ok: boolean; ms: number; tail: string } {
	const t0 = performance.now();
	try {
		const out = execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		return {
			ok: true,
			ms: Math.round(performance.now() - t0),
			tail: out.trim().split("\n").slice(-3).join(" | ").slice(0, 240),
		};
	} catch (error: unknown) {
		const err = error as { stdout?: string; stderr?: string; message?: string };
		const combined = `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message ?? ""}`.trim();
		return {
			ok: false,
			ms: Math.round(performance.now() - t0),
			tail: combined.split("\n").slice(-5).join(" | ").slice(0, 320),
		};
	}
}

const gitRev = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8" }).trim();
const gitBranch = execFileSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" }).trim();

// 1) CLI startup timings
const versionTiming = measureCmdMedianMs("bun", ["run", "bin/nakata.ts", "--version"], 5);
const helpTiming = measureCmdMedianMs("bun", ["run", "bin/nakata.ts", "--help"], 5);

// 2) TUI transcript rendering benchmark (3x median of 8000 rows + exact SHA)
const transcriptMedians: number[] = [];
const transcriptColds: number[] = [];
let transcript8kSha = "";
let transcript200Median = 0;
let transcript2kMedian = 0;
for (let i = 0; i < 3; i++) {
	const raw = execFileSync("bun", ["run", "scripts/bench-tui-transcript.ts"], { cwd, encoding: "utf8" });
	const rows = raw
		.trim()
		.split("\n")
		.filter((l) => l.startsWith("{"))
		.map((l) => JSON.parse(l) as { rows: number; median_ms: number; cold_ms: number; frame_sha256: string });
	const r200 = rows.find((r) => r.rows === 200);
	const r2k = rows.find((r) => r.rows === 2000);
	const r8k = rows.find((r) => r.rows === 8000);
	if (r200) transcript200Median = Number(r200.median_ms.toFixed(3));
	if (r2k) transcript2kMedian = Number(r2k.median_ms.toFixed(3));
	if (r8k) {
		transcriptMedians.push(Number(r8k.median_ms.toFixed(3)));
		transcriptColds.push(Number(r8k.cold_ms.toFixed(3)));
		transcript8kSha = r8k.frame_sha256;
	}
}

// 3) Reliability & Golden Policy benchmark
const relRaw = execFileSync("bun", ["run", "scripts/bench-reliability.ts", "--quick"], { cwd, encoding: "utf8" });
const relJsonStart = relRaw.indexOf("{");
const rel = JSON.parse(relRaw.slice(relJsonStart)) as {
	pass: boolean;
	load: { durationMs: number; p95TaskMs: number; throughputPerSecond: number; failed: number };
	golden: {
		modes: {
			baseline: { meanTaskSuccess: number; incorrectCompletionClaims: number; modelTurns: number; simulatedTokens: number };
			orchestrated: { meanTaskSuccess: number; incorrectCompletionClaims: number; modelTurns: number; simulatedTokens: number };
			"orchestrated-verifier": { meanTaskSuccess: number; incorrectCompletionClaims: number; modelTurns: number; simulatedTokens: number };
			"learned-policy": { meanTaskSuccess: number; incorrectCompletionClaims: number; modelTurns: number; simulatedTokens: number };
		};
	};
};

// 4) Hard regression & quality gates
const typecheckGate = runGate("bun", ["run", "typecheck"]);
const lintGate = runGate("bun", ["run", "lint"]);
const agiGate = runGate("bun", [
	"test",
	"src/bench/reliability.test.ts",
	"src/harness/rsi-cycle.test.ts",
	"src/harness/rsi-backlog.test.ts",
	"--timeout",
	"30000",
]);

const verifierSuccess = rel.golden.modes["orchestrated-verifier"].meanTaskSuccess;
const learnedSuccess = rel.golden.modes["learned-policy"].meanTaskSuccess;
const allGatesPass =
	rel.pass &&
	rel.load.failed === 0 &&
	typecheckGate.ok &&
	lintGate.ok &&
	agiGate.ok;

const report = {
	timestamp: new Date().toISOString(),
	gitRev,
	gitBranch,
	metrics: {
		startup_version_ms: versionTiming.medianMs,
		startup_help_ms: helpTiming.medianMs,
		transcript_200_median_ms: transcript200Median,
		transcript_2k_median_ms: transcript2kMedian,
		transcript_8k_median_ms: Number(median(transcriptMedians).toFixed(3)),
		transcript_8k_cold_ms: Number(median(transcriptColds).toFixed(3)),
		transcript_8k_sha256: transcript8kSha,
		reliability_load_ms: Number(rel.load.durationMs.toFixed(2)),
		reliability_p95_ms: Number(rel.load.p95TaskMs.toFixed(2)),
		reliability_throughput_tps: Number(rel.load.throughputPerSecond.toFixed(2)),
		golden_baseline_success: Number(rel.golden.modes.baseline.meanTaskSuccess.toFixed(4)),
		golden_verifier_success: Number(verifierSuccess.toFixed(4)),
		golden_learned_success: Number(learnedSuccess.toFixed(4)),
		golden_learned_lift: Number((learnedSuccess - verifierSuccess).toFixed(4)),
		golden_learned_false_claims: rel.golden.modes["learned-policy"].incorrectCompletionClaims,
		golden_learned_turns: rel.golden.modes["learned-policy"].modelTurns,
		golden_learned_tokens: rel.golden.modes["learned-policy"].simulatedTokens,
	},
	gates: {
		reliability_pass: rel.pass,
		typecheck: typecheckGate,
		lint: lintGate,
		agi_and_rsi_tests: agiGate,
	},
	sprPass: allGatesPass,
};

const outIdx = process.argv.indexOf("--out");
if (outIdx >= 0 && process.argv[outIdx + 1]) {
	writeFileSync(resolve(process.argv[outIdx + 1]!), `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(allGatesPass ? 0 : 1);
