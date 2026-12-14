#!/usr/bin/env bun
// Coding-suite live arm: runs the REAL nakata binary against each fixed
// coding task in an isolated git worktree, grades by the held-out test
// command, and writes a cli-harness-shaped summary.json so `bun run
// bench:aggregate` re-scores it on the same leaderboard as every other harness.
//
//   bun run scripts/coding-suite.ts --live [--model <id>] [--max-turns N] [--max-ms N] [--task <id>]
//
// WARNING: --live spends paid model calls (one run per task). Not part of CI.

import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	CODING_SUITE,
	type CodingTask,
	type CodingTaskResult,
	suiteHash,
	toCliHarnessSummary,
} from "../src/bench/coding-suite.ts";
import { buildLiveEnv, parseEvalMetrics } from "../src/bench/live-helpers.ts";

function arg(name: string): string | undefined {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
	console.log(`Coding-suite live arm (paid model calls)

Usage:
  bun run scripts/coding-suite.ts --live [options]

Options:
  --live             required cost guard
  --model <id>       actor model (default: SVELKA_EVAL_MODEL or deepseek-v4-flash)
  --max-turns <n>    per-task turn cap (default: 30)
  --max-ms <n>       per-task wall-clock cap (default: 600000)
  --task <id>        run one task instead of the whole suite
  -h, --help         show this help

Suite hash: ${suiteHash()}`);
	process.exit(0);
}

if (!process.argv.includes("--live")) {
	console.error(
		`Coding suite spends paid model calls. Re-run with explicit --live.\nSuite hash: ${suiteHash()}`,
	);
	process.exit(2);
}

const repo = resolve(process.cwd());
const defaultModel = process.env.NVIDIA_API_KEY
	? "nvidia/nemotron-3.5-lightning-30b-a3b"
	: "deepseek-v4-flash";
const model = arg("--model") ?? process.env.SVELKA_EVAL_MODEL ?? defaultModel;
const maxTurns = Number(arg("--max-turns") ?? 30);
const maxMs = Number(arg("--max-ms") ?? 600_000);
const nakataBin = process.env.NAKATA_BIN ?? join(repo, "bin", "nakata.ts");
const taskArg = arg("--task");
const tasks: CodingTask[] = taskArg ? CODING_SUITE.filter((t) => t.id === taskArg) : CODING_SUITE;
if (tasks.length === 0) {
	console.error(`No task matches --task ${taskArg}. Known: ${CODING_SUITE.map((t) => t.id).join(", ")}`);
	process.exit(2);
}

function runTask(task: CodingTask): CodingTaskResult {
	const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const worktree = join(tmpdir(), `nakata-coding-${task.id}-${process.pid}-${randomBytes(5).toString("hex")}`);
	execFileSync("git", ["-C", repo, "worktree", "add", "--detach", worktree, head], { stdio: "ignore" });
	const started = performance.now();
	let agentExitCode = -1;
	let verifyExitCode = -1;
	let parsed = parseEvalMetrics("");
	try {
		for (const [rel, content] of Object.entries(task.files)) {
			const target = join(worktree, rel);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content, "utf8");
		}
		const env = buildLiveEnv({
			model,
			maxTurns,
			environment: {
				NAKATA_MEMORY_BUDGET: "1",
				SVELKA_FALLBACK_MODELS: "",
			},
		});
		const agent = spawnSync(
			nakataBin,
			["--lean", "--permission-mode", "dontAsk", "-p", task.goal],
			{
				cwd: worktree,
				encoding: "utf8",
				timeout: maxMs,
				env,
			},
		);
		agentExitCode = agent.status ?? -1;
		parsed = parseEvalMetrics(String(agent.stdout ?? ""));
		const verify = spawnSync(task.verify[0]!, task.verify.slice(1), {
			cwd: worktree,
			encoding: "utf8",
			timeout: maxMs,
			env: process.env,
		});
		verifyExitCode = verify.status ?? -1;
	} finally {
		execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktree], { stdio: "ignore" });
	}
	return {
		taskId: task.id,
		model,
		agentExitCode,
		verifyExitCode,
		costUsd: parsed.status === "ok" ? parsed.metrics.costUsd : null,
		tokens: parsed.status === "ok" ? parsed.metrics.tokens : null,
		durationMs: Math.round(performance.now() - started),
	};
}

const hash = suiteHash();
const results = tasks.map(runTask);
const summary = toCliHarnessSummary(results, hash);

const outRoot = process.env.CLI_HARNESS_OUT ?? join(repo, "cli-harness-results");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = join(outRoot, `coding-suite-${stamp}`);
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2));

console.log(`coding-suite · model ${model} · suite ${hash.slice(0, 12)}`);
console.log("task          agent  verify  pass   cost      tokens  ms");
console.log("------------  -----  ------  -----  --------  ------  ------");
for (const r of results) {
	const pass = r.verifyExitCode === 0 ? "PASS" : "FAIL";
	const cost = r.costUsd === null ? "—" : `$${r.costUsd.toFixed(4)}`;
	console.log(
		`${r.taskId.padEnd(12)}  ${String(r.agentExitCode).padStart(5)}  ${String(r.verifyExitCode).padStart(6)}  ${pass.padEnd(5)}  ${cost.padStart(8)}  ${String(r.tokens ?? "—").padStart(6)}  ${String(r.durationMs).padStart(6)}`,
	);
}
console.log(`\nwrote ${join(runDir, "summary.json")}`);
console.log("re-score: bun run bench:aggregate");
