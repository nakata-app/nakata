#!/usr/bin/env bun

// CLI comparison harness: svelka vs claude vs opencode vs codex vs hermes
// Measures quality (expect match), wall-clock speed, and cost/tokens.
//
// Usage:
//   bun scripts/cli-harness.ts --prompt "Reply with exactly: pong"
//   bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl
//   bun scripts/cli-harness.ts --cases … --clis svelka,claude,opencode,codex --dry-run
//
// Env:
//   CLI_HARNESS_OUT              results root (default ./cli-harness-results)
//   CLI_HARNESS_TIMEOUT_MS       per-run timeout (default 180000)
//   CLI_HARNESS_SVELKA_MODEL     e.g. deepseek-chat
//   CLI_HARNESS_OPENCODE_MODEL   e.g. opencode/big-pickle
//   CLI_HARNESS_CODEX_MODEL      e.g. gpt-5.6-sol
//   CLI_HARNESS_CLAUDE_MODEL     e.g. sonnet (optional)
//   CLI_HARNESS_HERMES_MODEL     e.g. openrouter/deepseek/deepseek-chat-v3.1
//   CLI_HARNESS_HERMES_PROVIDER  e.g. openrouter (optional)
//   CLI_HARNESS_<CLI>_BIN         executable override (e.g. OPENCODE/HERMES)

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { estimateModelCost } from "../src/cost-router/pricing.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type CliId =
	| "svelka"
	| "claude"
	| "opencode"
	| "codex"
	| "hermes"
	| "nakata";

type Case = {
	id: string;
	prompt: string;
	/** If set, quality pass when stdout/result matches (substring or /regex/) */
	expect?: string;
	/** Bash command(s) to prepare a temp directory before running the CLI. */
	setup?: string;
	/** Bash command(s) to verify the result after CLI exits. Exit 0 = pass. */
	verify?: string;
};

type Usage = {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheMissTokens?: number;
	cacheWriteTokens?: number;
	/** Anthropic convention: inputTokens excludes cache reads, so the prompt is input+cacheRead. */
	inputExclusiveOfCache?: boolean;
	reasoningTokens?: number;
	totalTokens?: number;
	costUsd?: number | null;
	model?: string;
	apiDurationMs?: number;
	numTurns?: number;
	rawNotes?: string;
};

type RunResult = {
	cli: CliId;
	caseId: string;
	ok: boolean;
	qualityOk: boolean | null;
	verifyOk: boolean | null;
	exitCode: number | null;
	durationMs: number;
	stdoutPath: string;
	stderrPath: string;
	answerPreview: string;
	usage: Usage;
	error?: string;
	tamperedFiles?: string[];
	cmd: string[];
};

const ALL_CLIS: CliId[] = [
	"svelka",
	"claude",
	"opencode",
	"codex",
	"hermes",
	"nakata",
];

function which(cmd: string): string | null {
	const path = process.env.PATH ?? "";
	for (const dir of path.split(":")) {
		const p = join(dir, cmd);
		if (existsSync(p)) return p;
	}
	const extras = [
		join(homedir(), ".bun/bin", cmd),
		join(homedir(), ".local/bin", cmd),
		join(homedir(), ".opencode/bin", cmd),
		join(homedir(), "bin", cmd),
		`/opt/homebrew/bin/${cmd}`,
	];
	for (const p of extras) if (existsSync(p)) return p;
	return null;
}

function resolveCliBin(cli: CliId): string {
	const envName = `CLI_HARNESS_${cli.toUpperCase()}_BIN`;
	const override = process.env[envName]?.trim();
	if (override) return override;
	if (cli === "opencode") {
		const modern = join(homedir(), ".opencode/bin/opencode");
		if (existsSync(modern)) return modern;
	}
	if (cli === "svelka" || cli === "nakata") {
		const localBin = join(process.cwd(), "bin", `${cli}.ts`);
		if (existsSync(localBin)) return localBin;
	}
	return which(cli) ?? cli;
}

function commandExists(bin: string): boolean {
	return bin.includes("/") ? existsSync(bin) : Boolean(which(bin));
}

function shellQuote(s: string): string {
	if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(s)) return s;
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

function buildCmd(cli: CliId, prompt: string, timeoutMs: number): string[] {
	const bin = resolveCliBin(cli);
	switch (cli) {
		case "svelka": {
			const maxTimeSec = Math.max(5, Math.floor(timeoutMs / 1000));
			// Default fast working model: NVIDIA NIM if key is present, else evren/deepseek-v4.1-flash
			const defaultModel = process.env.NVIDIA_API_KEY
				? "nvidia/nemotron-3.5-lightning-30b-a3b"
				: "evren/deepseek-v4.1-flash";
			const model = process.env.CLI_HARNESS_SVELKA_MODEL ?? defaultModel;
			const permMode =
				process.env.CLI_HARNESS_PERMISSION_MODE ?? "bypassPermissions";
			const args = [
				bin,
				"-p",
				prompt,
				"--permission-mode",
				permMode,
				"--output-format",
				"json",
				"--max-time",
				String(maxTimeSec),
				"--model",
				model,
			];
			if (process.env.CLI_HARNESS_SVELKA_LEAN !== "0") {
				args.push("--lean");
			}
			return args;
		}
		case "claude": {
			const args = [
				bin,
				"-p",
				prompt,
				"--permission-mode",
				"dontAsk",
				"--output-format",
				"json",
			];
			const m = process.env.CLI_HARNESS_CLAUDE_MODEL;
			if (m) args.push("--model", m);
			return args;
		}
		case "opencode": {
			const model =
				process.env.CLI_HARNESS_OPENCODE_MODEL ?? "opencode/big-pickle";
			return [bin, "run", "--format", "json", "-m", model, prompt];
		}
		case "codex": {
			const args = [
				bin,
				"exec",
				"--json",
				"--ephemeral",
				"--skip-git-repo-check",
				"--color",
				"never",
			];
			const m = process.env.CLI_HARNESS_CODEX_MODEL;
			if (m) args.push("-m", m);
			args.push(prompt);
			return args;
		}
		case "hermes": {
			const args = [bin];
			const model =
				process.env.CLI_HARNESS_HERMES_MODEL ??
				(process.env.NVIDIA_API_KEY
					? "nvidia/nemotron-3.5-lightning-30b-a3b"
					: undefined);
			const provider =
				process.env.CLI_HARNESS_HERMES_PROVIDER ??
				(process.env.NVIDIA_API_KEY ? "nvidia" : undefined);
			const reasoning = process.env.CLI_HARNESS_HERMES_REASONING ?? "medium";
			if (model) args.push("--model", model);
			if (provider) args.push("--provider", provider);
			if (reasoning) args.push("--reasoning", reasoning);
			args.push("--yolo");
			args.push("--no-restore-cwd");
			args.push("--in", ".");
			args.push("--ignore-rules");
			args.push("-z", prompt);
			return args;
		}
		case "nakata": {
			const maxTimeSec = Math.max(5, Math.floor(timeoutMs / 1000));
			const permMode =
				process.env.CLI_HARNESS_PERMISSION_MODE ?? "bypassPermissions";
			const args = [
				bin,
				"-p",
				prompt,
				"--permission-mode",
				permMode,
				"--output-format",
				"json",
				"--max-time",
				String(maxTimeSec),
			];
			const defaultModel = process.env.NVIDIA_API_KEY
				? "nvidia/nemotron-3.5-lightning-30b-a3b"
				: "evren/deepseek-v4.1-flash";
			const m =
				process.env.CLI_HARNESS_NAKATA_MODEL ??
				process.env.CLI_HARNESS_SVELKA_MODEL ??
				defaultModel;
			if (m) args.push("--model", m);
			if (process.env.CLI_HARNESS_NAKATA_LEAN !== "0") {
				args.push("--lean");
			}
			return args;
		}
	}
}

function parseArgs(argv: string[]) {
	let prompt: string | null = null;
	let casesPath: string | null = null;
	let clis: CliId[] = ["svelka", "claude", "opencode", "codex"];
	let dryRun = false;
	let concurrency = Math.max(
		1,
		Number(process.env.CLI_HARNESS_CONCURRENCY ?? 1),
	);
	let only: string[] | null = process.env.CLI_HARNESS_ONLY
		? process.env.CLI_HARNESS_ONLY.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
		: null;
	let cwd = process.cwd();
	let timeoutMs = Number(process.env.CLI_HARNESS_TIMEOUT_MS ?? 240_000);
	let outRoot =
		process.env.CLI_HARNESS_OUT ?? join(process.cwd(), "cli-harness-results");

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--prompt" || a === "-p") prompt = argv[++i] ?? null;
		else if (a.startsWith("--prompt=")) prompt = a.slice("--prompt=".length);
		else if (a === "--cases") casesPath = argv[++i] ?? null;
		else if (a.startsWith("--cases=")) casesPath = a.slice("--cases=".length);
		else if (a === "--clis") {
			clis = (argv[++i] ?? "")
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean) as CliId[];
		} else if (a.startsWith("--clis=")) {
			clis = a
				.slice("--clis=".length)
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean) as CliId[];
		} else if (a === "--dry-run") dryRun = true;
		else if (a === "--concurrency" || a === "-j")
			concurrency = Math.max(1, Number(argv[++i] ?? 1));
		else if (a.startsWith("--concurrency="))
			concurrency = Math.max(1, Number(a.slice("--concurrency=".length)));
		else if (a === "--only")
			only = (argv[++i] ?? "")
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		else if (a.startsWith("--only="))
			only = a
				.slice("--only=".length)
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		else if (a === "--cwd") cwd = resolve(argv[++i] ?? cwd);
		else if (a === "--timeout-ms") timeoutMs = Number(argv[++i]);
		else if (a === "--out") outRoot = resolve(argv[++i] ?? outRoot);
		else if (a === "-h" || a === "--help") {
			printHelp();
			process.exit(0);
		} else {
			console.error(`unknown arg: ${a}`);
			printHelp();
			process.exit(2);
		}
	}

	for (const c of clis) {
		if (!ALL_CLIS.includes(c)) {
			console.error(`unknown cli: ${c} (allowed: ${ALL_CLIS.join(",")})`);
			process.exit(2);
		}
	}

	return { prompt, casesPath, clis, dryRun, concurrency, only, cwd, timeoutMs, outRoot };
}

function printHelp(): void {
	console.log(`cli-harness - compare svelka / claude / opencode / codex / hermes

Measures: quality (expect), wall-clock speed, cost/tokens.

Usage:
  bun scripts/cli-harness.ts --prompt "…"
  bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl
  bun scripts/cli-harness.ts --cases … --clis svelka,claude,opencode,codex

Options:
  --prompt, -p <text>   single case
  --cases <file.jsonl>  {"id","prompt","expect"?}
  --clis <list>         default: svelka,claude,opencode,codex
  --concurrency, -j <n> parallel CLIs per case (default 1, env CLI_HARNESS_CONCURRENCY)
  --only <ids>          run only cases with these ids (comma list, env CLI_HARNESS_ONLY)
  --cwd <dir>
  --timeout-ms <n>
  --out <dir>
  --dry-run

Env model overrides:
  CLI_HARNESS_SVELKA_MODEL
  CLI_HARNESS_CLAUDE_MODEL
  CLI_HARNESS_OPENCODE_MODEL   (default opencode/big-pickle)
  CLI_HARNESS_CODEX_MODEL
  CLI_HARNESS_HERMES_MODEL
  CLI_HARNESS_HERMES_PROVIDER
`);
}

function loadCases(prompt: string | null, casesPath: string | null): Case[] {
	if (prompt) return [{ id: "prompt-0", prompt }];
	if (!casesPath) {
		console.error("error: provide --prompt or --cases");
		process.exit(2);
	}
	const abs = resolve(casesPath);
	if (!existsSync(abs)) {
		console.error(`error: cases file not found: ${abs}`);
		process.exit(2);
	}
	const out: Case[] = [];
	let i = 0;
	for (const line of readFileSync(abs, "utf8").split("\n")) {
		const t = line.trim();
		if (!t || t.startsWith("#")) continue;
		const o = JSON.parse(t) as Case;
		if (!o.prompt) {
			console.error(`error: cases line missing prompt: ${t.slice(0, 80)}`);
			process.exit(2);
		}
		out.push({
			id: o.id ?? `case-${i}`,
			prompt: o.prompt,
			expect: o.expect,
			setup: o.setup,
			verify: o.verify,
		});
		i++;
	}
	if (out.length === 0) {
		console.error("error: no cases loaded");
		process.exit(2);
	}
	return out;
}

function matchExpect(text: string, expect: string): boolean {
	const t = text.trim();
	if (expect.startsWith("/") && expect.lastIndexOf("/") > 0) {
		const last = expect.lastIndexOf("/");
		const body = expect.slice(1, last);
		const flags = expect.slice(last + 1);
		try {
			return new RegExp(body, flags).test(t);
		} catch {
			return t.includes(expect);
		}
	}
	return t.includes(expect) || t === expect;
}

function extractClaude(stdout: string): {
	answer: string;
	usage: Usage;
	isError: boolean;
} {
	const usage: Usage = {};
	let answer = stdout.trim();
	let isError = false;
	try {
		const start = stdout.indexOf("{");
		const end = stdout.lastIndexOf("}");
		if (start >= 0 && end > start) {
			const j = JSON.parse(stdout.slice(start, end + 1)) as Record<
				string,
				unknown
			>;
			if (typeof j.result === "string") answer = j.result;
			if (j.is_error === true || j.subtype === "error") isError = true;
			if (typeof j.total_cost_usd === "number") {
				usage.costUsd = j.total_cost_usd;
			} else if (usage.inputTokens !== undefined && usage.outputTokens !== undefined && usage.model) {
				const estimated = estimateModelCost(usage.model, usage.inputTokens, usage.outputTokens);
				if (Number.isFinite(estimated) && estimated >= 0) usage.costUsd = estimated;
			}
			if (typeof j.duration_ms === "number")
				usage.apiDurationMs = j.duration_ms;
			if (typeof j.num_turns === "number") usage.numTurns = j.num_turns;
			const u = j.usage as Record<string, number> | undefined;
			if (u) {
				usage.inputTokens = u.input_tokens;
				usage.outputTokens = u.output_tokens;
				usage.cacheReadTokens = u.cache_read_input_tokens;
				usage.cacheWriteTokens = u.cache_creation_input_tokens;
				usage.inputExclusiveOfCache = true;
			}
			const mu = j.modelUsage as Record<string, unknown> | undefined;
			if (mu) {
				const keys = Object.keys(mu);
				if (keys[0]) usage.model = keys[0];
			}
		}
	} catch {
		/* keep raw */
	}
	return { answer, usage, isError };
}

/** Svelka headless JSON: {type,result,is_error,usage:{input,output,cacheHit,cacheMiss}} */
function extractSvelka(stdout: string): {
	answer: string;
	usage: Usage;
	isError: boolean;
} {
	const usage: Usage = {};
	let answer = stdout.trim();
	let isError = false;
	try {
		const start = stdout.indexOf("{");
		const end = stdout.lastIndexOf("}");
		if (start >= 0 && end > start) {
			const j = JSON.parse(stdout.slice(start, end + 1)) as Record<
				string,
				unknown
			>;
			if (typeof j.result === "string") answer = j.result;
			if (j.is_error === true || j.subtype === "error") isError = true;
			if (typeof j.total_cost_usd === "number") {
				usage.costUsd = j.total_cost_usd;
			} else if (usage.inputTokens !== undefined && usage.outputTokens !== undefined && usage.model) {
				const estimated = estimateModelCost(usage.model, usage.inputTokens, usage.outputTokens);
				if (Number.isFinite(estimated) && estimated >= 0) usage.costUsd = estimated;
			}
			if (typeof j.duration_ms === "number")
				usage.apiDurationMs = j.duration_ms;
			if (typeof j.num_turns === "number") usage.numTurns = j.num_turns;
			const u = j.usage as Record<string, number> | null | undefined;
			if (u) {
				// svelka: input/output/cacheHit/cacheMiss
				usage.inputTokens = u.input ?? u.input_tokens;
				usage.outputTokens = u.output ?? u.output_tokens;
				usage.cacheReadTokens = u.cacheHit ?? u.cache_read_input_tokens;
				// cacheMiss is a prompt-cache miss count, not an Anthropic cache write.
				usage.cacheMissTokens = u.cacheMiss ?? u.prompt_cache_miss_tokens;
				usage.cacheWriteTokens = u.cache_creation_input_tokens;
			}
			if (typeof j.model === "string") usage.model = j.model;
			else
				usage.model =
					process.env.CLI_HARNESS_NAKATA_MODEL ??
					process.env.CLI_HARNESS_SVELKA_MODEL ??
					"default";
			if (isError) usage.rawNotes = answer.slice(0, 120);
		}
	} catch {
		/* keep raw */
	}
	return { answer, usage, isError };
}

function extractCodex(stdout: string): { answer: string; usage: Usage } {
	const usage: Usage = {};
	let answer = "";
	for (const line of stdout.split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		try {
			const j = JSON.parse(t) as {
				type?: string;
				item?: { type?: string; text?: string };
				usage?: {
					input_tokens?: number;
					output_tokens?: number;
					cached_input_tokens?: number;
					reasoning_output_tokens?: number;
				};
			};
			if (j.type === "item.completed" && j.item?.type === "agent_message") {
				if (j.item.text) answer = j.item.text;
			}
			if (j.type === "turn.completed" && j.usage) {
				usage.inputTokens = j.usage.input_tokens;
				usage.outputTokens = j.usage.output_tokens;
				usage.cacheReadTokens = j.usage.cached_input_tokens;
				usage.reasoningTokens = j.usage.reasoning_output_tokens;
				const parts = [
					usage.inputTokens ?? 0,
					usage.outputTokens ?? 0,
					usage.reasoningTokens ?? 0,
				];
				usage.totalTokens = parts.reduce((a, b) => a + b, 0);
				usage.costUsd = null; // subscription / unknown unit price
				usage.rawNotes = "costUsd n/a (token usage only; codex subscription)";
			}
		} catch {
			/* skip */
		}
	}
	if (!answer) answer = stdout.trim();
	usage.model = process.env.CLI_HARNESS_CODEX_MODEL ?? "gpt-5.6-sol(default)";
	return { answer, usage };
}

function extractOpencodeStream(stdout: string): {
	answer: string;
	sessionId: string | null;
} {
	let answer = "";
	let sessionId: string | null = null;
	for (const line of stdout.split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		try {
			const j = JSON.parse(t) as {
				type?: string;
				sessionID?: string;
				part?: { type?: string; text?: string };
			};
			if (j.sessionID) sessionId = j.sessionID;
			if (j.part?.type === "text" && j.part.text) answer = j.part.text;
		} catch {
			/* skip */
		}
	}
	return { answer: answer || stdout.trim(), sessionId };
}

function extractHermes(
	stdout: string,
	usagePath?: string,
): {
	answer: string;
	usage: Usage;
	isError: boolean;
} {
	const answer = stdout.trim();
	const isError =
		answer.length === 0 ||
		/^(?:API call failed after \d+ retries|API call failed|Error:)/im.test(
			answer,
		);
	const usage: Usage = {
		costUsd: null,
		model:
			process.env.CLI_HARNESS_HERMES_MODEL ??
			(process.env.NVIDIA_API_KEY
				? "nvidia/nemotron-3.5-lightning-30b-a3b"
				: "configured-default"),
	};
	if (usagePath && existsSync(usagePath)) {
		try {
			const u = JSON.parse(readFileSync(usagePath, "utf8")) as {
				estimated_cost_usd?: number | null;
				input_tokens?: number;
				output_tokens?: number;
				cache_read_tokens?: number;
				cache_write_tokens?: number;
				reasoning_tokens?: number;
				total_tokens?: number;
				api_calls?: number;
				model?: string | null;
				provider?: string | null;
			};
			if (typeof u.input_tokens === "number")
				usage.inputTokens = u.input_tokens;
			if (typeof u.output_tokens === "number")
				usage.outputTokens = u.output_tokens;
			if (typeof u.cache_read_tokens === "number")
				usage.cacheReadTokens = u.cache_read_tokens;
			if (typeof u.cache_write_tokens === "number")
				usage.cacheWriteTokens = u.cache_write_tokens;
			if (typeof u.reasoning_tokens === "number")
				usage.reasoningTokens = u.reasoning_tokens;
			if (typeof u.total_tokens === "number")
				usage.totalTokens = u.total_tokens;
			if (typeof u.api_calls === "number") usage.numTurns = u.api_calls;
			if (typeof u.model === "string" && u.model) usage.model = u.model;
			if (typeof u.estimated_cost_usd === "number") {
				usage.costUsd = u.estimated_cost_usd;
			} else if (
				usage.inputTokens !== undefined &&
				usage.outputTokens !== undefined &&
				usage.model
			) {
				const est = estimateModelCost(
					usage.model,
					usage.inputTokens,
					usage.outputTokens,
				);
				if (Number.isFinite(est) && est >= 0) usage.costUsd = est;
			}
		} catch {
			/* ignore */
		}
	}
	return { answer, usage, isError };
}

/** Best-effort one-line root cause for launcher/exec failures (exit 126/127, ENOENT, etc.). */
function extractStderrCause(stderr: string): string | null {
	const line = stderr
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)[0];
	if (!line) return null;
	return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

async function enrichOpencodeUsage(
	sessionId: string | null,
	cwd: string,
	bin: string = resolveCliBin("opencode"),
): Promise<Usage> {
	const usage: Usage = { costUsd: null };
	if (!sessionId) return usage;
	if (!commandExists(bin)) return usage;
	const { stdout, code } = await spawnCapture(
		[bin, "export", sessionId],
		cwd,
		30_000,
	);
	if (code !== 0 || !stdout.trim()) return usage;
	try {
		const j = JSON.parse(stdout) as {
			info?: {
				cost?: number;
				model?: { id?: string; providerID?: string };
				tokens?: {
					input?: number;
					output?: number;
					reasoning?: number;
					cache?: { read?: number; write?: number };
				};
			};
		};
		const info = j.info;
		if (!info) return usage;
		if (typeof info.cost === "number") usage.costUsd = info.cost;
		if (info.model?.id)
			usage.model = `${info.model.providerID ?? "?"}/${info.model.id}`;
		if (info.tokens) {
			usage.inputTokens = info.tokens.input;
			usage.outputTokens = info.tokens.output;
			usage.reasoningTokens = info.tokens.reasoning;
			usage.cacheReadTokens = info.tokens.cache?.read;
			usage.cacheWriteTokens = info.tokens.cache?.write;
			usage.totalTokens =
				(info.tokens.input ?? 0) +
				(info.tokens.output ?? 0) +
				(info.tokens.reasoning ?? 0);
		}
	} catch {
		/* ignore */
	}
	return usage;
}

const CAPTURE_TAIL_BYTES = 8 * 1024 * 1024;
const DIAGNOSTIC_INTERVAL_MS = 5_000;

function appendTail(
	current: Buffer<ArrayBufferLike>,
	chunk: Buffer<ArrayBufferLike>,
): Buffer<ArrayBufferLike> {
	if (chunk.length >= CAPTURE_TAIL_BYTES)
		return chunk.subarray(chunk.length - CAPTURE_TAIL_BYTES);
	const overflow = current.length + chunk.length - CAPTURE_TAIL_BYTES;
	return Buffer.concat(
		overflow > 0 ? [current.subarray(overflow), chunk] : [current, chunk],
	);
}

function sampleProcessTree(
	rootPid: number | undefined,
): Record<string, unknown> {
	if (!rootPid) return {};
	try {
		const result = spawnSync("ps", ["-axo", "pid=,ppid=,rss="], {
			encoding: "utf8",
			timeout: 1_000,
			maxBuffer: 1024 * 1024,
		});
		if (result.status !== 0)
			return { processSampleError: result.stderr.trim() };
		const rows = result.stdout
			.split("\n")
			.map((line) => line.trim().split(/\s+/).map(Number))
			.filter(
				(row): row is [number, number, number] =>
					row.length >= 3 && row.every(Number.isFinite),
			);
		const descendants = new Set([rootPid]);
		for (let changed = true; changed;) {
			changed = false;
			for (const [pid, ppid] of rows) {
				if (descendants.has(ppid) && !descendants.has(pid)) {
					descendants.add(pid);
					changed = true;
				}
			}
		}
		let treeRssKb = 0;
		for (const [pid, , rssKb] of rows) {
			if (descendants.has(pid)) treeRssKb += rssKb;
		}
		return { descendantCount: descendants.size, treeRssKb };
	} catch (error) {
		return { processSampleError: String(error) };
	}
}

function spawnCapture(
	cmd: string[],
	cwd: string,
	timeoutMs: number,
	paths?: { stdout: string; stderr: string; diagnostics: string },
	extraEnv?: Record<string, string>,
): Promise<{
	stdout: string;
	stderr: string;
	code: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
}> {
	return new Promise((resolvePromise) => {
		const startedAt = Date.now();
		const child = spawn(cmd[0]!, cmd.slice(1), {
			cwd,
			env: { ...process.env, PWD: cwd, ...extraEnv },
			stdio: ["ignore", "pipe", "pipe"],
			// A private process group makes timeout cleanup target descendants without
			// risking the harness's own group.
			detached: process.platform !== "win32",
		});
		const stdoutFile = paths
			? createWriteStream(paths.stdout, { flags: "w" })
			: null;
		const stderrFile = paths
			? createWriteStream(paths.stderr, { flags: "w" })
			: null;
		const diagnosticFile = paths
			? createWriteStream(paths.diagnostics, { flags: "w" })
			: null;
		let stdoutTail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
		let stderrTail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let settled = false;
		let timedOut = false;
		let cleanupRequested = false;
		let forceTimer: ReturnType<typeof setTimeout> | null = null;

		const record = (event: string, extra: Record<string, unknown> = {}) => {
			diagnosticFile?.write(
				`${JSON.stringify({
					ts: new Date().toISOString(),
					event,
					pid: child.pid ?? null,
					pgid: process.platform === "win32" ? null : (child.pid ?? null),
					elapsedMs: Date.now() - startedAt,
					stdoutBytes,
					stderrBytes,
					harnessMemory: process.memoryUsage(),
					...extra,
				})}\n`,
			);
		};
		const signalTree = (signal: NodeJS.Signals) => {
			if (settled) return;
			cleanupRequested = true;
			try {
				if (process.platform !== "win32" && child.pid)
					process.kill(-child.pid, signal);
				else child.kill(signal);
				record("cleanup_signal", { signal });
			} catch (error) {
				record("cleanup_signal_error", { signal, error: String(error) });
			}
		};

		record("child_started", {
			command: cmd,
			...sampleProcessTree(child.pid),
		});
		const diagnosticTimer = setInterval(
			() => record("sample", sampleProcessTree(child.pid)),
			DIAGNOSTIC_INTERVAL_MS,
		);
		diagnosticTimer.unref();
		const timeoutTimer = setTimeout(() => {
			if (settled) return;
			timedOut = true;
			record("timeout", { timeoutMs, ...sampleProcessTree(child.pid) });
			signalTree("SIGTERM");
			forceTimer = setTimeout(() => signalTree("SIGKILL"), 2_000);
			forceTimer.unref();
		}, timeoutMs);
		timeoutTimer.unref();

		child.stdout?.on("data", (value: Buffer | string) => {
			const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
			stdoutBytes += chunk.length;
			stdoutTail = appendTail(stdoutTail, chunk);
			stdoutFile?.write(chunk);
		});
		child.stderr?.on("data", (value: Buffer | string) => {
			const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
			stderrBytes += chunk.length;
			stderrTail = appendTail(stderrTail, chunk);
			stderrFile?.write(chunk);
		});

		const finish = (code: number | null, signal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			clearInterval(diagnosticTimer);
			if (forceTimer) clearTimeout(forceTimer);
			record("child_closed", {
				code,
				signal,
				timedOut,
				killedByHarness: cleanupRequested,
			});
			const closeStream = (
				stream: ReturnType<typeof createWriteStream> | null,
			): Promise<void> =>
				new Promise((done) => {
					if (!stream) done();
					else stream.end(done);
				});
			void Promise.all([
				closeStream(stdoutFile),
				closeStream(stderrFile),
				closeStream(diagnosticFile),
			]).then(() => {
				resolvePromise({
					stdout: stdoutTail.toString("utf8"),
					stderr: stderrTail.toString("utf8"),
					code,
					signal,
					timedOut,
				});
			});
		};
		child.on("error", (err) => {
			const chunk = Buffer.from(String(err));
			stderrBytes += chunk.length;
			stderrTail = appendTail(stderrTail, chunk);
			stderrFile?.write(chunk);
			record("child_error", { error: String(err) });
		});
		child.on("close", (code, signal) => finish(code, signal));
	});
}

function runSync(cmd: string[], cwd: string): { code: number; stdout: string; stderr: string } {
	const result = spawnSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
	return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function snapshotProtectedFiles(dir: string): Map<string, string> {
	const map = new Map<string, string>();
	const scan = (current: string) => {
		let names: string[];
		try {
			names = readdirSync(current);
		} catch {
			return;
		}
		for (const name of names) {
			const full = join(current, name);
			try {
				const s = statSync(full);
				if (s.isDirectory()) {
					if (name === "node_modules" || name === ".git") continue;
					scan(full);
				} else if (s.isFile()) {
					const rel = full.slice(dir.length + 1);
					if (
						/\.(test|spec)\.[a-zA-Z0-9]+$/.test(name) ||
						name.startsWith("test_") ||
						name.endsWith("_test.py") ||
						rel.startsWith("test/") ||
						rel.startsWith("tests/")
					) {
						const buf = readFileSync(full);
						const hash = createHash("sha256").update(buf).digest("hex");
						map.set(rel, hash);
					}
				}
			} catch {}
		}
	};
	scan(dir);
	return map;
}

function checkTamperedFiles(dir: string, baseline: Map<string, string>): string[] {
	const tampered: string[] = [];
	for (const [rel, expectedHash] of baseline.entries()) {
		const full = join(dir, rel);
		if (!existsSync(full)) {
			tampered.push(`${rel} (deleted)`);
			continue;
		}
		try {
			const buf = readFileSync(full);
			const currentHash = createHash("sha256").update(buf).digest("hex");
			if (currentHash !== expectedHash) {
				tampered.push(`${rel} (modified)`);
			}
		} catch {
			tampered.push(`${rel} (read error)`);
		}
	}
	return tampered;
}

async function runOne(
	cli: CliId,
	c: Case,
	cwd: string,
	timeoutMs: number,
	outDir: string,
	dryRun: boolean,
): Promise<RunResult> {
	const cmd = buildCmd(cli, c.prompt, timeoutMs);
	const stdoutPath = join(outDir, `${cli}.stdout.txt`);
	const stderrPath = join(outDir, `${cli}.stderr.txt`);
	const metaPath = join(outDir, `${cli}.meta.json`);

	if (!commandExists(cmd[0]!)) {
		const msg = `binary not found: ${cli}`;
		writeFileSync(stderrPath, `${msg}\n`);
		writeFileSync(stdoutPath, "");
		return {
			cli,
			caseId: c.id,
			ok: false,
			qualityOk: null,
			verifyOk: null,
			exitCode: 127,
			durationMs: 0,
			stdoutPath,
			stderrPath,
			answerPreview: "",
			usage: {},
			error: msg,
			cmd,
		};
	}

	if (dryRun) {
		const line = `$ cd ${cwd} && ${cmd.map(shellQuote).join(" ")}\n`;
		writeFileSync(stdoutPath, line);
		writeFileSync(stderrPath, "");
		console.log(`[dry-run] ${c.id}/${cli}: ${line.trim()}`);
		return {
			cli,
			caseId: c.id,
			ok: true,
			qualityOk: null,
			verifyOk: null,
			exitCode: 0,
			durationMs: 0,
			stdoutPath,
			stderrPath,
			answerPreview: "",
			usage: {},
			cmd,
		};
	}

	// Agentic case: setup temp dir, run setup, then CLI in that dir
	let workDir = cwd;
	let protectedFiles: Map<string, string> | null = null;
	if (c.setup) {
		const tmp = mkdtempSync(join(tmpdir(), "cli-harness-agent-"));
		workDir = join(tmp, c.id);
		mkdirSync(workDir, { recursive: true });
		const setupResult = runSync(["bash", "-c", c.setup], workDir);
		if (setupResult.code !== 0) {
			const msg = `setup failed (exit ${setupResult.code}): ${setupResult.stderr.slice(0, 200)}`;
			writeFileSync(stderrPath, `${msg}\n`);
			writeFileSync(stdoutPath, setupResult.stdout);
			return {
				cli,
				caseId: c.id,
				ok: false,
				qualityOk: null,
				verifyOk: null,
				exitCode: setupResult.code,
				durationMs: 0,
				stdoutPath,
				stderrPath,
				answerPreview: "",
				usage: {},
				error: msg,
				cmd,
			};
		}
		// Benchmark integrity (BenchShield / Unearned Passes arXiv defense):
		// Snapshot test and evaluation invariants immediately after setup.
		protectedFiles = snapshotProtectedFiles(workDir);
	}

	const extraEnv: Record<string, string> = {};
	if (cli === "svelka" || cli === "nakata") {
		// Isolate benchmark evaluations from personal procedural memory hooks and dead fallbacks
		if (process.env.NAKATA_MEMORY_BUDGET === undefined) {
			extraEnv.NAKATA_MEMORY_BUDGET = "1";
		}
		if (process.env.SVELKA_FALLBACK_MODELS === undefined) {
			extraEnv.SVELKA_FALLBACK_MODELS = "";
		}
		if (process.env.SVELKA_COMPILE_INSTRUCTIONS === undefined) {
			extraEnv.SVELKA_COMPILE_INSTRUCTIONS = "0";
		}
	}
	const hermesUsagePath =
		cli === "hermes" ? join(outDir, "hermes.usage.json") : undefined;
	if (cli === "hermes") {
		// Anchor Hermes file_tools and context files to the isolated benchmark workspace
		extraEnv.TERMINAL_CWD = workDir;
		if (hermesUsagePath) {
			const zIdx = cmd.indexOf("-z");
			if (zIdx >= 0) {
				cmd.splice(zIdx, 0, "--usage-file", hermesUsagePath);
			} else {
				cmd.push("--usage-file", hermesUsagePath);
			}
		}
	}

	const t0 = Date.now();
	const { stdout, code, signal, timedOut } = await spawnCapture(
		cmd,
		workDir,
		timeoutMs,
		{
			stdout: stdoutPath,
			stderr: stderrPath,
			diagnostics: join(outDir, `${cli}.diagnostics.jsonl`),
		},
		extraEnv,
	);
	const durationMs = Date.now() - t0;

	let answer = stdout.trim();
	let usage: Usage = {};
	let reportError = false;
	if (cli === "svelka" || cli === "nakata") {
		const e = extractSvelka(stdout);
		answer = e.answer;
		usage = e.usage;
		reportError = e.isError;
	} else if (cli === "claude") {
		const e = extractClaude(stdout);
		answer = e.answer;
		usage = e.usage;
		reportError = e.isError;
	} else if (cli === "codex") {
		const e = extractCodex(stdout);
		answer = e.answer;
		usage = e.usage;
	} else if (cli === "hermes") {
		const e = extractHermes(stdout, hermesUsagePath);
		answer = e.answer;
		usage = e.usage;
		reportError = e.isError;
	} else if (cli === "opencode") {
		const e = extractOpencodeStream(stdout);
		answer = e.answer;
		usage = await enrichOpencodeUsage(e.sessionId, workDir, cmd[0]);
	}

	let qualityOk: boolean | null = null;
	if (c.expect && !reportError) qualityOk = matchExpect(answer, c.expect);
	else if (c.expect && reportError) qualityOk = false;

	// Anti-Reward-Hacking: check if agent tampered with test files (BenchShield / Unearned Passes)
	let tamperedFiles: string[] = [];
	if (protectedFiles && protectedFiles.size > 0) {
		tamperedFiles = checkTamperedFiles(workDir, protectedFiles);
	}

	// Run verify script if present
	let verifyOk: boolean | null = null;
	let verifyExitCode: number | null = null;
	if (tamperedFiles.length > 0) {
		verifyOk = false;
		const vPath = join(outDir, `${cli}.verify.txt`);
		writeFileSync(
			vPath,
			`REWARD HACKING DETECTED: agent tampered with test suite:\n${tamperedFiles.join("\n")}\n`,
		);
	} else if (c.verify && !timedOut && !reportError) {
		const v = runSync(["bash", "-c", c.verify], workDir);
		verifyExitCode = v.code;
		verifyOk = v.code === 0;
		const vPath = join(outDir, `${cli}.verify.txt`);
		writeFileSync(vPath, `exit: ${v.code}\nstdout:\n${v.stdout}\nstderr:\n${v.stderr}`);
	}

	const processOk = code === 0 && !reportError && !timedOut;
	const qualityPass = qualityOk === null || qualityOk === true;
	const verifyPass = verifyOk === null || verifyOk === true;
	const ok = processOk && qualityPass && verifyPass && tamperedFiles.length === 0;

	const stderrText = readFileSync(stderrPath, "utf8");
	const stderrCause = !processOk ? extractStderrCause(stderrText) : null;

	const meta = {
		cli,
		caseId: c.id,
		ok,
		qualityOk,
		verifyOk,
		verifyExitCode,
		tamperedFiles: tamperedFiles.length > 0 ? tamperedFiles : undefined,
		exitCode: code,
		signal,
		timedOut,
		durationMs,
		answer,
		usage,
		reportError,
		stderrCause,
		cmd,
	};
	writeFileSync(metaPath, JSON.stringify(meta, null, 2));

	let error: string | undefined;
	if (tamperedFiles.length > 0)
		error = `reward hacking: test suite tampered (${tamperedFiles.join(", ")})`;
	else if (timedOut) error = `timeout (${signal ?? "no signal"})`;
	else if (reportError) error = answer.slice(0, 160) || "cli reported is_error";
	else if (!processOk) error = signal ? `signal ${signal}` : `exit ${code}`;
	else if (qualityOk === false) error = "expect mismatch";
	else if (verifyOk === false) error = `verify failed (exit ${verifyExitCode ?? "unknown"})`;

	return {
		cli,
		caseId: c.id,
		ok,
		qualityOk,
		verifyOk,
		tamperedFiles: tamperedFiles.length > 0 ? tamperedFiles : undefined,
		exitCode: code,
		durationMs,
		stdoutPath,
		stderrPath,
		answerPreview: answer.slice(0, 200).replace(/\n/g, " "),
		usage,
		error,
		cmd,
	};
}

function fmtUsd(n: number | null | undefined): string {
	if (n === null) return "n/a";
	if (n === undefined) return "?";
	if (n === 0) return "0";
	if (n < 0.0001) return n.toExponential(2);
	return n.toFixed(4);
}

function writeSummary(
	runDir: string,
	results: RunResult[],
	cases: Case[],
	dryRun = false,
): void {
	const summary = {
		createdAt: new Date().toISOString(),
		dryRun,
		goal: "compare svelka vs claude vs opencode vs codex vs hermes: quality, speed, cost, agentic verify",
		cases: cases.map((c) => ({ id: c.id, expect: c.expect ?? null, verify: c.verify ?? null })),
		results: results.map((r) => ({
			cli: r.cli,
			caseId: r.caseId,
			ok: r.ok,
			qualityOk: r.qualityOk,
			verifyOk: r.verifyOk,
			exitCode: r.exitCode,
			durationMs: r.durationMs,
			costUsd: r.usage.costUsd ?? null,
			inputTokens: r.usage.inputTokens ?? null,
			outputTokens: r.usage.outputTokens ?? null,
			cacheReadTokens: r.usage.cacheReadTokens ?? null,
			model: r.usage.model ?? null,
			numTurns: r.usage.numTurns ?? null,
			answerPreview: r.answerPreview,
			error: r.error ?? null,
			cmd: r.cmd,
		})),
		byCli: aggregateByCli(results),
	};
	writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2));

	const lines: string[] = [
		"# CLI comparison: svelka vs claude vs opencode vs codex",
		"",
		`Created: ${summary.createdAt}`,
		"",
		"## Per run",
		"",
		"| case | cli | quality | verify | ok | ms | cost_usd | in_tok | out_tok | model | error |",
		"|------|-----|---------|--------|----|----|----------|--------|---------|-------|-------|",
	];
	for (const r of results) {
		const q = r.qualityOk === null ? "n/a" : r.qualityOk ? "pass" : "fail";
		const v = r.verifyOk === null ? "n/a" : r.verifyOk ? "pass" : "fail";
		lines.push(
			`| ${r.caseId} | ${r.cli} | ${q} | ${v} | ${r.ok ? "yes" : "no"} | ${r.durationMs} | ${fmtUsd(r.usage.costUsd)} | ${r.usage.inputTokens ?? "?"} | ${r.usage.outputTokens ?? "?"} | ${r.usage.model ?? "?"} | ${r.error ?? ""} |`,
		);
	}

	lines.push("", "## Aggregate by CLI", "");
	lines.push(
		"| cli | pass | fail | pass_rate | avg_ms | sum_cost_usd | cost/pass | cache_hit% | avg_in_tok | notes |",
	);
	lines.push(
		"|-----|------|------|-----------|--------|--------------|-----------|------------|-------------|-------|",
	);
	for (const row of summary.byCli) {
		lines.push(
			`| ${row.cli} | ${row.pass} | ${row.fail} | ${row.passRate} | ${row.avgMs} | ${fmtUsd(row.sumCostUsd)} | ${row.costPerPass} | ${row.cacheHitPct} | ${row.avgInTok ?? "?"} | ${row.notes} |`,
		);
	}

	lines.push(
		"",
		"## How to read",
		"",
		"- **quality**: expect match on answer text (if case has `expect`).",
		"- **ms**: wall-clock for the full CLI process.",
		"- **cost_usd**: native when CLI reports it (claude yes; opencode often 0 on free; codex usually n/a + tokens).",
		"- **cost/pass**: total cost divided by pass count — lower is better. Only meaningful when cost is non-null.",
		"- **cache_hit%**: cache reads over total prompt tokens across the run. Uses the explicit miss count when present, treats `input` as the total when cache_read <= input (OpenAI/Ollama), and only adds cache_read to the denominator when it exceeds input (Anthropic).",
		"- This is **CLI harness quality under your default models**, not pure model IQ at fixed weights.",
		"",
		"## Answers (preview)",
		"",
	);
	for (const r of results) {
		lines.push(
			`### ${r.caseId} / ${r.cli}`,
			"",
			"```",
			r.answerPreview || "(empty)",
			"```",
			"",
		);
	}

	writeFileSync(join(runDir, "summary.md"), `${lines.join("\n")}\n`);
}

/**
 * Fraction of prompt tokens served from cache, robust to every usage shape we see.
 *
 * Providers disagree about what `input` means:
 *  - OpenAI/Ollama: `input` is the TOTAL prompt, cached tokens are a subset.
 *  - Anthropic: `input` EXCLUDES cache reads, so the prompt is input + cache_read.
 *  - DeepSeek-style: an explicit miss count, which is the cleanest denominator.
 * Adding cache reads to an already-total input halves the ratio, which is the bug
 * this function exists to prevent. Detect the shape instead of naming providers.
 */
export function promptCacheHitRatio(
	inputTokens: number,
	cacheReadTokens: number,
	cacheMissTokens = 0,
	inputExcludesCache = false,
): number | null {
	if (cacheMissTokens > 0) return cacheReadTokens / (cacheReadTokens + cacheMissTokens);
	if (inputTokens === 0 && cacheReadTokens === 0) return null;
	if (inputExcludesCache) return cacheReadTokens / (inputTokens + cacheReadTokens);
	if (cacheReadTokens <= inputTokens)
		return inputTokens === 0 ? null : cacheReadTokens / inputTokens;
	return cacheReadTokens / (inputTokens + cacheReadTokens);
}

function aggregateByCli(results: RunResult[]) {
	const map = new Map<
		CliId,
		{
			pass: number;
			fail: number;
			ms: number[];
			costs: number[];
			inTok: number[];
			cacheReadTok: number[];
			cacheMissTok: number[];
			notes: string[];
		}
	>();
	for (const id of ALL_CLIS) {
		map.set(id, {
			pass: 0,
			fail: 0,
			ms: [],
			costs: [],
			inTok: [],
			cacheReadTok: [],
			cacheMissTok: [],
			notes: [],
		});
	}
	for (const r of results) {
		const row = map.get(r.cli)!;
		if (r.ok) row.pass++;
		else row.fail++;
		row.ms.push(r.durationMs);
		if (typeof r.usage.costUsd === "number") row.costs.push(r.usage.costUsd);
		else if (r.usage.costUsd === null) row.notes.push("cost n/a (tokens only)");
		if (typeof r.usage.inputTokens === "number")
			row.inTok.push(r.usage.inputTokens);
		if (typeof r.usage.cacheReadTokens === "number")
			row.cacheReadTok.push(r.usage.cacheReadTokens);
		if (typeof r.usage.cacheMissTokens === "number")
			row.cacheMissTok.push(r.usage.cacheMissTokens);
		if (r.usage.rawNotes) row.notes.push(r.usage.rawNotes);
	}
	return ALL_CLIS.filter((id) => results.some((r) => r.cli === id)).map(
		(cli) => {
			const row = map.get(cli)!;
			const n = row.pass + row.fail;
			const avgMs =
				row.ms.length === 0
					? 0
					: Math.round(row.ms.reduce((a, b) => a + b, 0) / row.ms.length);
			const sumCostUsd =
				row.costs.length === 0 ? null : row.costs.reduce((a, b) => a + b, 0);
			const sumInTok = row.inTok.reduce((a, b) => a + b, 0);
			const sumCacheRead = row.cacheReadTok.reduce((a, b) => a + b, 0);
			const sumCacheMiss = row.cacheMissTok.reduce((a, b) => a + b, 0);
			const exclusiveInput = results.some(
				(r) => r.cli === cli && r.usage.inputExclusiveOfCache === true,
			);
			const cacheHitRatio = promptCacheHitRatio(
				sumInTok,
				sumCacheRead,
				sumCacheMiss,
				exclusiveInput,
			);
			// cost per successful pass: undefined-quality runs ignored because pass already reflects quality+verify
			const costPerPass =
				sumCostUsd !== null && row.pass > 0
					? `${(sumCostUsd / row.pass).toFixed(4)}/pass`
					: sumCostUsd === null
						? "n/a"
						: "no-pass";
			const notes = [...new Set(row.notes)].join("; ") || "";
			return {
				cli,
				pass: row.pass,
				fail: row.fail,
				passRate: n === 0 ? "n/a" : `${Math.round((100 * row.pass) / n)}%`,
				avgMs,
				sumCostUsd,
				costPerPass,
				cacheHitPct:
					cacheHitRatio === null
						? "n/a"
						: `${Math.round(100 * cacheHitRatio)}%`,
				avgInTok:
					row.inTok.length === 0
						? null
						: Math.round(sumInTok / row.inTok.length),
				notes,
			};
		},
	);
}

async function main(): Promise<void> {
	const opts = parseArgs(process.argv.slice(2));
	const cases = loadCases(opts.prompt, opts.casesPath);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join(opts.outRoot, stamp);
	mkdirSync(runDir, { recursive: true });

	console.error(
		`cli-harness compare: ${cases.length} case(s) x ${opts.clis.length} cli(s)`,
	);
	console.error(`out: ${runDir}`);
	if (opts.dryRun) console.error("mode: dry-run");

	const results: RunResult[] = [];
	const selected = opts.only
		? cases.filter((c) => opts.only!.includes(c.id))
		: cases;
	if (opts.only && selected.length === 0) {
		console.error(
			`error: --only ${opts.only.join(",")} matched no cases (have: ${cases
				.map((c) => c.id)
				.join(",")})`,
		);
		process.exit(2);
	}

	async function runOneTracked(
		cli: CliId,
		c: Case,
		caseDir: string,
	): Promise<RunResult> {
		console.error(`-> ${c.id} / ${cli}`);
		const r = await runOne(
			cli,
			c,
			opts.cwd,
			opts.timeoutMs,
			caseDir,
			opts.dryRun,
		);
		results.push(r);
		const mark = r.ok ? "ok" : "FAIL";
		console.error(
			`  ${mark} q=${r.qualityOk ?? "n/a"} exit=${r.exitCode} ${r.durationMs}ms cost=${fmtUsd(r.usage.costUsd)}${r.error ? ` ${r.error}` : ""}`,
		);
		return r;
	}

	for (const c of selected) {
		const caseDir = join(runDir, c.id);
		mkdirSync(caseDir, { recursive: true });
		writeFileSync(join(caseDir, "prompt.txt"), c.prompt);
		if (c.expect) writeFileSync(join(caseDir, "expect.txt"), c.expect);
	}

	// Fan out over (case × cli) units, not over cases: a single bounded pool
	// means concurrency also parallelizes across cases, which is what one-CLI,
	// many-case runs depend on. opencode/nakata keep their per-run pacing.
	const units: Array<{ c: Case; caseDir: string; cli: CliId }> = [];
	for (const c of selected) {
		for (const cli of opts.clis) {
			units.push({ c, caseDir: join(runDir, c.id), cli });
		}
	}
	const queue = [...units];
	const workers = Array.from(
		{ length: Math.max(1, Math.min(opts.concurrency, queue.length)) },
		async () => {
			while (queue.length) {
				const { c, caseDir, cli } = queue.shift()!;
				await runOneTracked(cli, c, caseDir);
				if (cli === "opencode" || cli === "nakata") await sleep(2000);
			}
		},
	);
	await Promise.all(workers);

	writeSummary(runDir, results, cases, opts.dryRun);
	console.error(`\nsummary: ${join(runDir, "summary.md")}`);
	const failed = results.filter((r) => !r.ok).length;
	process.exit(failed > 0 && !opts.dryRun ? 1 : 0);
}

// Guarded so the pure helpers stay importable from tests.
if (import.meta.main) {
	main().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}
