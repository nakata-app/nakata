#!/usr/bin/env bun
// Headless leak harness: runs the REAL svelka headless CLI against the mock SSE
// provider in a temp HOME and samples the child's RSS (via `ps`) over time.
//
// Scenarios (SVELKA_LEAK_CASE):
//   stream    - one prompt, mock streams MOCK_TOKENS chunks (provider buffer leak)
//   loop      - --max-turns N, mock always answers with a tool call (engine loop leak)
//   turns     - run M prompts each with -p (session accumulation across processes)
//
// Env:
//   SVELKA_LEAK_CASE    stream | loop | turns      (default stream)
//   SVELKA_LEAK_SECONDS cap on scenario wall time (default 60)
//   MOCK_TOKENS         passed through to the mock (default 5000)
//   MOCK_DELAY_MS       passed through (default 2)
//   SVELKA_SMOL         "1" to run with `bun --smol` (default: without)
//
// Output: log lines `t=<ms> rss=<mb> cpu=<pct>` to stderr + `-leak.<case>.log`.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CASE = process.env.SVELKA_LEAK_CASE ?? "stream";
const SECONDS = Number(process.env.SVELKA_LEAK_SECONDS ?? 60);
const SMOL = process.env.SVELKA_SMOL === "1";
const HOME_DIR = mkdtempSync(join(tmpdir(), "svelka-leak-"));
mkdirSync(join(HOME_DIR, ".svelka"), { recursive: true });

const MOCK_PORT = Number(process.env.MOCK_PORT ?? 8947);
const TOKENS = Number(process.env.MOCK_TOKENS ?? 5000);
const DELAY = Number(process.env.MOCK_DELAY_MS ?? 2);

const project = "/Users/macmini/Projects/svelka-work";
const logPath = `/tmp/svelka-leak.${CASE}.log`;

function log(s: string): void {
	process.stderr.write(`${s}\n`);
}

const sample = (pid: number) => {
	// `ps -o rss= -o %cpu= -p PID`: RSS in KB, then CPU%.
	const { stdout } = Bun.spawnSync(
		["ps", "-o", "rss=", "-o", "%cpu=", "-p", String(pid)],
		{},
	);
	const line = String(stdout).trim();
	const [rssKb, cpu] = line.split(/\s+/).map(Number);
	return { rssMb: Math.round((rssKb || 0) / 1024), cpu: cpu || 0 };
};

function buildArgs(): string[] {
	const base = ["run"];
	if (SMOL) base.push("--smol");
	base.push("bin/svelka.ts");
	if (CASE === "stream" || CASE === "turns") {
		base.push("-p", "Say hello, then stop. Do not use any tools.");
	} else if (CASE === "loop") {
		base.push("-p", "Loop: use tools repeatedly.");
		base.push("--max-turns", String(process.env.SVELKA_MAX_TURNS ?? 30));
	}
	return base;
}

async function runOnce(promptIdx: number): Promise<number> {
	const env: Record<string, string> = {
		...(process.env as Record<string, string>),
		HOME: HOME_DIR,
		SVELKA_HOME: HOME_DIR,
		SVELKA_PROVIDER: "custom",
		CUSTOM_LLM_BASE_URL: `http://localhost:${MOCK_PORT}/v1`,
		OPENAI_API_KEY: "sk-mock",
		SVELKA_MODEL: "mock-model",
		SVELKA_LEAN: "0",
		SVELKA_PERMISSION_MODE: "bypassPermissions",
		SVELKA_DISABLE_TELEMETRY: "1",
		SVELKA_NO_EMAIL_GATE: "1",
		SVELKA_MEMORY_PER_TURN: "0",
		SVELKA_MEMORY_WRITEBACK: "0",
		SVELKA_MEMORY_FEEDBACK: "0",
		NO_COLOR: "1",
		FORCE_COLOR: "0",
		TERM: "dumb",
	};
	const args = buildArgs();
	if (CASE === "turns") {
		// turns mode appends a per-run prompt.
		const i = args.indexOf("-p");
		args[i + 1] = `turn ${promptIdx}: answer in one word only.`;
	}
	const child = spawn("bun", args, {
		cwd: project,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	// Drain output without retaining it: the harness must not create its own
	// unbounded capture while measuring the child process.
	child.stdout.resume();
	child.stderr.resume();
	const t0 = Date.now();
	let last = { rssMb: 0, cpu: 0 };
	const interval = setInterval(() => {
		last = sample(child.pid!);
		const dt = Date.now() - t0;
		log(`  t=${dt}ms rss=${last.rssMb}MB cpu=${last.cpu}%`);
	}, 500);
	const exited = await new Promise<number>((resolve) => {
		child.on("close", (code) => resolve(code ?? -1));
	});
	clearInterval(interval);
	const dt = Date.now() - t0;
	log(`  [done] exit=${exited} dur=${dt}ms final_rss=${last.rssMb}MB`);
	return last.rssMb;
}

async function main(): Promise<void> {
	log(
		`[leak] case=${CASE} smol=${SMOL} home=${HOME_DIR} mock=:${MOCK_PORT} tokens=${TOKENS} delay=${DELAY}ms cap=${SECONDS}s`,
	);
	log(`[leak] log: ${logPath}`);
	const t0 = Date.now();
	let i = 0;
	const maxRuns =
		CASE === "turns" ? Number(process.env.SVELKA_TURN_COUNT ?? 10) : 1;
	while (Date.now() - t0 < SECONDS * 1000 && i < maxRuns) {
		i++;
		log(`[run ${i}/${maxRuns}]`);
		await runOnce(i);
		if (CASE !== "turns") break;
	}
	log(`[leak] finished ${i} run(s)`);
}

void main();
