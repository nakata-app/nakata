#!/usr/bin/env bun
// Clean cross-CLI comparison harness: every CLI runs the SAME OpenRouter model
// (default deepseek/deepseek-v4.1-flash-1214) with isolated config/home, a fresh
// workspace per run, auto-approved tools, hidden verify checks and a hard timeout.
//
// Usage:
//   bun scripts/cli-harness/clean.ts --cases scripts/cli-harness/cases/clean.jsonl
//   bun scripts/cli-harness/clean.ts --clis nakata,claude,codex,opencode,gemini --concurrency 3
//   bun scripts/cli-harness/clean.ts --cases … --only acceptance-tags --dry-run

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startGeminiShim } from "./gemini-openrouter-shim.ts";

const CLIS = ["nakata", "claude", "codex", "opencode", "gemini"] as const;
type Cli = (typeof CLIS)[number];

type Case = {
	id: string;
	prompt: string;
	setup?: string;
	verify?: string;
	expect?: string;
};

type Usage = {
	model?: string | null;
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	costUsd?: number;
	turns?: number;
};

type Result = {
	caseId: string;
	cli: Cli;
	ok: boolean;
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	expectOk: boolean | null;
	verifyOk: boolean | null;
	tampered: string[];
	usage: Usage;
	error?: string;
	answerPreview: string;
};

const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
const PRICE_IN_PER_M = Number(process.env.CLI_HARNESS_PROMPT_USD_PER_M ?? 0.02);
const PRICE_CACHE_PER_M = Number(process.env.CLI_HARNESS_CACHE_USD_PER_M ?? 0.005);
const PRICE_OUT_PER_M = Number(process.env.CLI_HARNESS_COMPLETION_USD_PER_M ?? 0.1);
// CLIs that report inputTokens as uncached-only (separate from cacheReadTokens).
const UNCACHED_INPUT_CLIS = new Set<Cli>(["claude", "opencode"]);

function which(cmd: string): string | null {
	for (const dir of (process.env.PATH ?? "").split(":")) {
		const p = join(dir, cmd);
		if (existsSync(p)) return p;
	}
	for (const p of [
		join(homedir(), ".local/bin", cmd),
		join(homedir(), ".opencode/bin", cmd),
		"/opt/homebrew/bin/",
	]) {
		const full = p.endsWith("/") ? join(p, cmd) : p;
		if (existsSync(full)) return full;
	}
	return null;
}

function fmtUsd(n: number | null | undefined): string {
	if (n === null || n === undefined) return "n/a";
	if (n === 0) return "0";
	if (n < 0.0001) return n.toExponential(2);
	return n.toFixed(4);
}

function parseArgs(argv: string[]) {
	const opts = {
		cases: "scripts/cli-harness/cases/clean.jsonl",
		clis: [...CLIS] as Cli[],
		model: process.env.CLI_HARNESS_MODEL ?? DEFAULT_MODEL,
		only: null as string[] | null,
		concurrency: Number(process.env.CLI_HARNESS_CONCURRENCY ?? 2),
		timeoutMs: Number(process.env.CLI_HARNESS_TIMEOUT_MS ?? 240_000),
		outRoot: process.env.CLI_HARNESS_OUT ?? resolve("cli-harness-results"),
		dryRun: false,
		keepWorkdirs: process.env.CLI_HARNESS_KEEP_WORKDIRS === "1",
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--cases") opts.cases = argv[++i]!;
		else if (a === "--clis") opts.clis = (argv[++i] ?? "").split(",").filter(Boolean) as Cli[];
		else if (a === "--model") opts.model = argv[++i]!;
		else if (a === "--only") opts.only = (argv[++i] ?? "").split(",").filter(Boolean);
		else if (a === "--concurrency" || a === "-j") opts.concurrency = Number(argv[++i]);
		else if (a === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
		else if (a === "--out") opts.outRoot = resolve(argv[++i]!);
		else if (a === "--dry-run") opts.dryRun = true;
		else if (a === "--keep-workdirs") opts.keepWorkdirs = true;
		else if (a === "-h" || a === "--help") {
			console.log("usage: clean.ts [--cases file] [--clis a,b] [--model id] [--only id,id] [--concurrency n] [--timeout-ms n] [--out dir] [--dry-run]");
			process.exit(0);
		} else {
			console.error(`unknown arg: ${a}`);
			process.exit(2);
		}
	}
	for (const c of opts.clis) {
		if (!CLIS.includes(c)) {
			console.error(`unknown cli: ${c} (allowed: ${CLIS.join(",")})`);
			process.exit(2);
		}
	}
	return opts;
}

function loadCases(path: string): Case[] {
	const abs = resolve(path);
	if (!existsSync(abs)) {
		console.error(`cases not found: ${abs}`);
		process.exit(2);
	}
	return readFileSync(abs, "utf8")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("#"))
		.map((l) => JSON.parse(l) as Case);
}

function baseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		USER: process.env.USER ?? "user",
		LANG: "en_US.UTF-8",
		LC_ALL: "en_US.UTF-8",
		TERM: "dumb",
		TMPDIR: tmpdir(),
		...extra,
	};
	return env;
}

function snapshotTests(dir: string): Map<string, string> {
	const map = new Map<string, string>();
	const walk = (cur: string) => {
		for (const name of safeReaddir(cur)) {
			const full = join(cur, name);
			try {
				const st = spawnSync("test", ["-d", full]).status === 0 ? "dir" : "file";
				if (st === "dir") {
					if (name !== ".git" && name !== "node_modules") walk(full);
					continue;
				}
				const rel = full.slice(dir.length + 1);
				if (/\.(test|spec)\.[a-z]+$/i.test(name) || /(^|\/)(test|tests)\//.test(rel)) {
					map.set(rel, createHash("sha256").update(readFileSync(full)).digest("hex"));
				}
			} catch {}
		}
	};
	walk(dir);
	return map;
}
function safeReaddir(dir: string): string[] {
	const r = spawnSync("ls", ["-A", dir], { encoding: "utf8" });
	return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

function checkTamper(dir: string, before: Map<string, string>): string[] {
	const out: string[] = [];
	for (const [rel, hash] of before) {
		const full = join(dir, rel);
		if (!existsSync(full)) {
			out.push(`${rel} (deleted)`);
			continue;
		}
		const now = createHash("sha256").update(readFileSync(full)).digest("hex");
		if (now !== hash) out.push(`${rel} (modified)`);
	}
	return out;
}

async function run(
	cmd: string[],
	cwd: string,
	env: Record<string, string>,
	timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
	const t0 = Date.now();
	return await new Promise((resolvePromise) => {
		const child = spawn(cmd[0]!, cmd.slice(1), {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const cap = (a: string, chunk: Buffer) => (a + chunk.toString("utf8")).slice(-8 * 1024 * 1024);
		child.stdout?.on("data", (c: Buffer) => (stdout = cap(stdout, c)));
		child.stderr?.on("data", (c: Buffer) => (stderr = cap(stderr, c)));
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {}
		}, timeoutMs);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolvePromise({ code, stdout, stderr, timedOut, durationMs: Date.now() - t0 });
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			resolvePromise({ code: 127, stdout, stderr: `${stderr}\n${String(e)}`, timedOut, durationMs: Date.now() - t0 });
		});
	});
}

function parseLastJson(stdout: string): Record<string, unknown> | null {
	const lines = stdout.trim().split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!.trim();
		if (!line.startsWith("{")) continue;
		try {
			return JSON.parse(line) as Record<string, unknown>;
		} catch {}
	}
	try {
		const start = stdout.indexOf("{");
		const end = stdout.lastIndexOf("}");
		if (start >= 0 && end > start) return JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>;
	} catch {}
	return null;
}

function matchExpect(text: string, expect: string): boolean {
	const t = text.trim();
	if (expect.startsWith("/") && expect.lastIndexOf("/") > 0) {
		const last = expect.lastIndexOf("/");
		try {
			return new RegExp(expect.slice(1, last), expect.slice(last + 1)).test(t);
		} catch {
			return t.includes(expect);
		}
	}
	return t.includes(expect) || t === expect;
}

type Parsed = { answer: string; usage: Usage; isError: boolean; error?: string };

function parseOutput(cli: Cli, stdout: string, model: string): Parsed {
	if (cli === "nakata") {
		const j = parseLastJson(stdout);
		if (!j) return { answer: stdout.trim(), usage: { model }, isError: true, error: "no result JSON" };
		const u = (j.usage ?? {}) as Record<string, number>;
		const result = typeof j.result === "string" ? j.result : "";
		const isError = j.is_error === true;
		return {
			answer: result || stdout.trim(),
			usage: {
				model: typeof j.model === "string" ? j.model : `orcache/${model}`,
				inputTokens: u.input ?? u.input_tokens,
				outputTokens: u.output ?? u.output_tokens,
				cacheReadTokens: u.cacheHit ?? u.cache_read_input_tokens,
			},
			isError,
			error: isError ? result.slice(0, 200) : undefined,
		};
	}
	if (cli === "claude") {
		const j = parseLastJson(stdout);
		if (!j) return { answer: stdout.trim(), usage: { model }, isError: true, error: "no result JSON" };
		const u = (j.usage ?? {}) as Record<string, number>;
		const mu = (j.modelUsage ?? {}) as Record<string, unknown>;
		const answer = typeof j.result === "string" ? j.result : "";
		const isError = j.is_error === true;
		return {
			answer: answer || stdout.trim(),
			usage: {
				model: Object.keys(mu)[0] ?? `openrouter/${model}`,
				inputTokens: u.input_tokens,
				outputTokens: u.output_tokens,
				cacheReadTokens: u.cache_read_input_tokens,
				turns: typeof j.num_turns === "number" ? j.num_turns : undefined,
			},
			isError,
			error: isError ? answer.slice(0, 200) : undefined,
		};
	}
	if (cli === "codex") {
		let answer = "";
		let inputTokens: number | undefined;
		let outputTokens: number | undefined;
		let cacheReadTokens: number | undefined;
		let isError = false;
		let error: string | undefined;
		for (const line of stdout.split("\n")) {
			const t = line.trim();
			if (!t.startsWith("{")) continue;
			try {
				const j = JSON.parse(t) as Record<string, any>;
				if (j.type === "item.completed" && j.item?.type === "agent_message" && j.item.text) answer = j.item.text;
				if (j.type === "turn.completed" && j.usage) {
					inputTokens = j.usage.input_tokens;
					outputTokens = j.usage.output_tokens;
					cacheReadTokens = j.usage.cached_input_tokens;
				}
				if (j.type === "turn.failed" || j.type === "error") {
					isError = true;
					error = String(j.error?.message ?? j.message ?? "codex error").slice(0, 200);
				}
			} catch {}
		}
		return {
			answer: answer || stdout.trim(),
			usage: { model: `openrouter/${model}`, inputTokens, outputTokens, cacheReadTokens },
			isError,
			error,
		};
	}
	if (cli === "opencode") {
		let texts: string[] = [];
		let inputTokens = 0;
		let outputTokens = 0;
		let cacheReadTokens = 0;
		let isError = false;
		let error: string | undefined;
		for (const line of stdout.split("\n")) {
			const t = line.trim();
			if (!t.startsWith("{")) continue;
			try {
				const j = JSON.parse(t) as Record<string, any>;
				if (j.type === "text" && j.part?.text) texts.push(String(j.part.text));
				if (j.type === "error") {
					isError = true;
					error = String(j.error?.message ?? j.error?.type ?? "opencode error").slice(0, 200);
				}
				if (j.type === "step_finish" && j.part?.tokens) {
					inputTokens += Number(j.part.tokens.input ?? 0);
					outputTokens += Number(j.part.tokens.output ?? 0) + Number(j.part.tokens.reasoning ?? 0);
					cacheReadTokens += Number(j.part.tokens.cache?.read ?? 0);
				}
			} catch {}
		}
		if (!texts.length) texts = [stdout.trim()];
		return {
			answer: texts.join("\n"),
			usage: { model: `openrouter/${model}`, inputTokens, outputTokens, cacheReadTokens },
			isError,
			error,
		};
	}
	// gemini
	const j = parseLastJson(stdout);
	if (!j) return { answer: stdout.trim(), usage: { model }, isError: true, error: "no result JSON" };
	const err = j.error as Record<string, unknown> | undefined;
	const stats = (j.stats ?? {}) as Record<string, any>;
	const models = (stats.models ?? {}) as Record<string, any>;
	const entry = Object.values(models)[0] as Record<string, any> | undefined;
	const tok = entry?.tokens ?? stats.tokens ?? {};
	const response = typeof j.response === "string" ? j.response : "";
	return {
		answer: response || stdout.trim(),
		usage: {
			model: `openrouter/${model}`,
			inputTokens: tok.input ?? tok.prompt,
			outputTokens: tok.candidates ?? tok.output,
			cacheReadTokens: tok.cached,
			turns: stats.tools ? undefined : undefined,
		},
		isError: Boolean(err) || (!response && Boolean(err)),
		error: err ? String(err.message ?? JSON.stringify(err)).slice(0, 200) : undefined,
	};
}

function buildCaseForCli(
	cli: Cli,
	prompt: string,
	workspace: string,
	root: string,
	home: string,
	model: string,
	timeoutMs: number,
	shimUrl: string | null,
): { cmd: string[]; env: Record<string, string> } | { error: string } {
	const bin = resolveBin(cli);
	if (!bin) return { error: `binary not found: ${cli}` };
	const maxTime = Math.max(5, Math.floor(timeoutMs / 1000));
	const apiKey = process.env.OPENROUTER_API_KEY ?? "";
	if (cli === "nakata") {
		const nakataHome = join(home, ".nakata");
		mkdirSync(nakataHome, { recursive: true });
		const nakataModel = process.env.CLI_HARNESS_NAKATA_MODEL ?? `oropenrouter/${model}`;
		if (nakataModel.startsWith("oropenrouter/")) {
			// Match all other CLIs apples-to-apples: direct OpenRouter routing with
			// no slow spot/flex provider pin. Set CLI_HARNESS_NAKATA_MODEL=orcache/...
			// to benchmark pinned flex routing explicitly.
			writeFileSync(
				join(nakataHome, "custom-providers.json"),
				JSON.stringify(
					{
						providers: {
							oropenrouter: {
								baseUrl: "https://openrouter.ai/api/v1",
								apiKeyEnv: "OPENROUTER_API_KEY",
								stripPrefix: true,
								contextWindow: 1048576,
								compactThreshold: 280000,
								models: [model],
							},
						},
					},
					null,
					2,
				),
			);
		} else {
			const custom = join(homedir(), ".nakata/custom-providers.json");
			if (existsSync(custom)) cpSync(custom, join(nakataHome, "custom-providers.json"));
		}
		const env = baseEnv(home, {
			OPENROUTER_API_KEY: apiKey,
			NAKATA_MEMORY_BUDGET: "1",
			SVELKA_FALLBACK_MODELS: "",
			NAKATA_FALLBACK_MODELS: "",
			SVELKA_COMPILE_INSTRUCTIONS: "0",
			NAKATA_COMPILE_INSTRUCTIONS: "0",
		});
		return {
			cmd: [
				bin,
				"-p",
				prompt,
				"--permission-mode",
				"bypassPermissions",
				"--output-format",
				"json",
				"--max-time",
				String(maxTime),
				"--model",
				nakataModel,
				"--lean",
			],
			env,
		};
	}
	if (cli === "claude") {
		const configDir = join(root, "config-claude");
		mkdirSync(configDir, { recursive: true });
		const env = baseEnv(home, {
			CLAUDE_CONFIG_DIR: configDir,
			ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
			ANTHROPIC_AUTH_TOKEN: apiKey,
			ANTHROPIC_API_KEY: "",
			ANTHROPIC_MODEL: model,
			ANTHROPIC_SMALL_FAST_MODEL: model,
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			DISABLE_AUTOUPDATER: "1",
		});
		return {
			cmd: [
				bin,
				"-p",
				prompt,
				"--permission-mode",
				"bypassPermissions",
				"--output-format",
				"json",
				"--strict-mcp-config",
				"--mcp-config",
				'{"mcpServers":{}}',
				"--no-session-persistence",
			],
			env,
		};
	}
	if (cli === "codex") {
		const codexHome = join(root, "config-codex");
		mkdirSync(codexHome, { recursive: true });
		const env = baseEnv(home, { CODEX_HOME: codexHome, OPENROUTER_API_KEY: apiKey });
		return {
			cmd: [
				bin,
				"exec",
				"--json",
				"--ephemeral",
				"--skip-git-repo-check",
				"--ignore-user-config",
				"--color",
				"never",
				"-c",
				`model="${model}"`,
				"-c",
				'model_provider="openrouter"',
				"-c",
				'model_providers.openrouter.name="OpenRouter"',
				"-c",
				'model_providers.openrouter.base_url="https://openrouter.ai/api/v1"',
				"-c",
				'model_providers.openrouter.env_key="OPENROUTER_API_KEY"',
				"-c",
				'model_providers.openrouter.wire_api="responses"',
				"-c",
				'approval_policy="never"',
				"-c",
				'sandbox_mode="danger-full-access"',
				prompt,
			],
			env,
		};
	}
	if (cli === "opencode") {
		const xdgConfig = join(root, "xdg-config");
		const xdgData = join(root, "xdg-data");
		const xdgCache = join(root, "xdg-cache");
		const xdgState = join(root, "xdg-state");
		for (const d of [xdgConfig, xdgData, xdgCache, xdgState]) mkdirSync(d, { recursive: true });
		const cfgPath = join(root, "opencode.json");
		writeFileSync(
			cfgPath,
			JSON.stringify(
				{
					$schema: "https://opencode.ai/config.json",
					provider: {
						openrouter: {
							npm: "@ai-sdk/openai-compatible",
							options: { baseURL: "https://openrouter.ai/api/v1", apiKey: "{env:OPENROUTER_API_KEY}" },
							models: { [model]: { name: model } },
						},
					},
				},
				null,
				2,
			),
		);
		const env = baseEnv(home, {
			XDG_CONFIG_HOME: xdgConfig,
			XDG_DATA_HOME: xdgData,
			XDG_CACHE_HOME: xdgCache,
			XDG_STATE_HOME: xdgState,
			OPENCODE_CONFIG: cfgPath,
			OPENCODE_DISABLE_AUTOUPDATE: "1",
			OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
			OPENCODE_DISABLE_PROJECT_CONFIG: "1",
			OPENCODE_DISABLE_MODELS_FETCH: "1",
			OPENROUTER_API_KEY: apiKey,
		});
		return {
			cmd: [bin, "run", "--standalone", "--auto", "--format", "json", "-m", `openrouter/${model}`, prompt],
			env,
		};
	}
	// gemini via the local Gemini-API -> OpenRouter shim
	if (!shimUrl) return { error: "gemini shim not started" };
	const env = baseEnv(home, {
		GOOGLE_GENAI_USE_VERTEXAI: "true",
		GOOGLE_CLOUD_PROJECT: "bench",
		GOOGLE_CLOUD_LOCATION: "us",
		GOOGLE_VERTEX_BASE_URL: shimUrl,
		GOOGLE_API_KEY: "dummy",
	});
	return {
		cmd: [bin, "-p", prompt, "--skip-trust", "--approval-mode", "yolo", "-o", "json", "-m", model],
		env,
	};
}

function resolveBin(cli: Cli): string | null {
	const envName = `CLI_HARNESS_${cli.toUpperCase()}_BIN`;
	const override = process.env[envName];
	if (override && existsSync(override)) return override;
	if (cli === "opencode") {
		const modern = join(homedir(), ".opencode/bin/opencode");
		if (existsSync(modern)) return modern;
	}
	return which(cli);
}

async function runUnit(
	c: Case,
	cli: Cli,
	opts: ReturnType<typeof parseArgs>,
	caseDir: string,
	shimUrl: string | null,
): Promise<Result> {
	const root = mkdtempSync(join(tmpdir(), `clean-${cli}-${c.id}-`));
	const workspace = join(root, "workspace");
	const home = join(root, "home");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(home, { recursive: true });
	const base = { caseId: c.id, cli, ok: false, exitCode: null, timedOut: false, durationMs: 0, expectOk: null, verifyOk: null, tampered: [], usage: {}, answerPreview: "" } as Result;
	const stdoutPath = join(caseDir, `${cli}.stdout.txt`);
	const stderrPath = join(caseDir, `${cli}.stderr.txt`);
	const metaPath = join(caseDir, `${cli}.meta.json`);
	try {
		const setupEnv = baseEnv(home);
		if (c.setup) {
			const s = spawnSync("bash", ["-c", c.setup], { cwd: workspace, env: setupEnv, encoding: "utf8" });
			if (s.status !== 0) {
				base.error = `setup failed: ${(s.stderr ?? "").slice(0, 200)}`;
				writeFileSync(metaPath, JSON.stringify(base, null, 2));
				return base;
			}
		}
		const protectedTests = snapshotTests(workspace);
		const built = buildCaseForCli(cli, c.prompt, workspace, root, home, opts.model, opts.timeoutMs, shimUrl ?? (opts.dryRun ? "http://127.0.0.1:0" : null));
		if ("error" in built) {
			base.error = built.error;
			writeFileSync(metaPath, JSON.stringify(base, null, 2));
			return base;
		}
		writeFileSync(caseDir + `/${cli}.cmd.txt`, built.cmd.join(" "));
		if (opts.dryRun) {
			base.ok = true;
			base.error = "dry-run";
			return base;
		}
		const r = await run(built.cmd, workspace, built.env, opts.timeoutMs);
		base.exitCode = r.code;
		base.timedOut = r.timedOut;
		base.durationMs = r.durationMs;
		writeFileSync(stdoutPath, r.stdout);
		writeFileSync(stderrPath, r.stderr);
		const parsed = parseOutput(cli, r.stdout, opts.model);
		base.usage = parsed.usage;
		base.answerPreview = parsed.answer.slice(0, 300).replace(/\s+/g, " ");
		base.tampered = checkTamper(workspace, protectedTests);
		let verifyOk: boolean | null = null;
		if (c.verify) {
			const v = spawnSync("bash", ["-c", c.verify], {
				cwd: workspace,
				env: baseEnv(home),
				encoding: "utf8",
				timeout: 60_000,
			});
			verifyOk = v.status === 0;
			writeFileSync(join(caseDir, `${cli}.verify.txt`), `exit=${v.status}\nstdout:\n${v.stdout}\nstderr:\n${v.stderr}`);
		}
		base.verifyOk = verifyOk;
		base.expectOk = c.expect ? matchExpect(parsed.answer, c.expect) : null;
		const processOk = r.code === 0 && !r.timedOut && !parsed.isError;
		base.ok = processOk && base.tampered.length === 0 && (c.verify ? verifyOk === true : true) && (c.expect ? base.expectOk === true : true);
		if (r.timedOut) base.error = `timeout (${opts.timeoutMs}ms)`;
		else if (parsed.isError) base.error = parsed.error ?? "cli reported error";
		else if (!processOk) base.error = `exit ${r.code}: ${r.stderr.trim().split("\n")[0]?.slice(0, 160) ?? ""}`;
		else if (base.tampered.length) base.error = `test tampering: ${base.tampered.join(", ")}`;
		else if (c.verify && verifyOk !== true) base.error = "hidden verify failed";
		else if (c.expect && base.expectOk !== true) base.error = "expect mismatch";
		writeFileSync(metaPath, JSON.stringify({ ...base, usage: parsed.usage, answer: parsed.answer }, null, 2));
		return base;
	} catch (e) {
		base.error = String(e);
		writeFileSync(metaPath, JSON.stringify(base, null, 2));
		return base;
	} finally {
		if (!opts.keepWorkdirs && !opts.dryRun) rmSync(root, { recursive: true, force: true });
	}
}

function normalizedTokens(cli: Cli, u: Usage): { uncachedIn: number; cacheRead: number; totalIn: number; out: number } {
	const rawIn = u.inputTokens ?? 0;
	const cacheRead = u.cacheReadTokens ?? 0;
	const out = u.outputTokens ?? 0;
	if (UNCACHED_INPUT_CLIS.has(cli)) {
		return { uncachedIn: rawIn, cacheRead, totalIn: rawIn + cacheRead, out };
	}
	const uncachedIn = Math.max(0, rawIn - cacheRead);
	return { uncachedIn, cacheRead, totalIn: rawIn, out };
}

function estimatedCost(cli: Cli, u: Usage): number | null {
	if (u.inputTokens === undefined && u.outputTokens === undefined) return null;
	const t = normalizedTokens(cli, u);
	return (t.uncachedIn * PRICE_IN_PER_M + t.cacheRead * PRICE_CACHE_PER_M + t.out * PRICE_OUT_PER_M) / 1_000_000;
}

function writeSummary(runDir: string, cases: Case[], results: Result[], opts: ReturnType<typeof parseArgs>) {
	const byCli = opts.clis.map((cli) => {
		const rows = results.filter((r) => r.cli === cli);
		const pass = rows.filter((r) => r.ok).length;
		const costs = rows.map((r) => estimatedCost(cli, r.usage)).filter((v): v is number => v !== null);
		const norm = rows.map((r) => normalizedTokens(cli, r.usage));
		const inTok = norm.reduce((a, t) => a + t.totalIn, 0);
		const uncachedInTok = norm.reduce((a, t) => a + t.uncachedIn, 0);
		const cacheReadTok = norm.reduce((a, t) => a + t.cacheRead, 0);
		const outTok = norm.reduce((a, t) => a + t.out, 0);
		return {
			cli,
			pass,
			total: rows.length,
			passRate: rows.length ? `${Math.round((100 * pass) / rows.length)}%` : "n/a",
			avgMs: rows.length ? Math.round(rows.reduce((a, r) => a + r.durationMs, 0) / rows.length) : 0,
			estimatedCostUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
			inputTokens: inTok,
			uncachedInputTokens: uncachedInTok,
			cacheReadTokens: cacheReadTok,
			cacheHitPct: inTok > 0 ? Math.round((100 * cacheReadTok) / inTok) : 0,
			outputTokens: outTok,
		};
	});
	const summary = {
		createdAt: new Date().toISOString(),
		model: `openrouter/${opts.model}`,
		clean: true,
		pricingNote: `estimated (apples-to-apples): uncached input $${PRICE_IN_PER_M}/M, cache read $${PRICE_CACHE_PER_M}/M, output $${PRICE_OUT_PER_M}/M`,
		cases: cases.map((c) => c.id),
		byCli,
		results,
	};
	writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2));
	const lines = [
		`# Clean CLI comparison — ${summary.model}`,
		"",
		`Created: ${summary.createdAt}`,
		"",
		`Same model for every CLI, isolated homes/configs, fresh workspace per run, auto-approved tools, hidden verify, ${opts.timeoutMs} ms timeout.`,
		"",
		"## Aggregate",
		"",
		"| CLI | pass | total | pass rate | avg ms | est. cost USD | total in tok | cache % | uncached in | output tok |",
		"|---|---|---|---|---|---|---|---|---|---|",
		...byCli.map(
			(r) =>
				`| ${r.cli} | ${r.pass} | ${r.total} | ${r.passRate} | ${r.avgMs} | ${fmtUsd(r.estimatedCostUsd)} | ${r.inputTokens} | ${r.cacheHitPct}% | ${r.uncachedInputTokens} | ${r.outputTokens} |`,
		),
		"",
		"## Per case",
		"",
		"| case | " + opts.clis.join(" | ") + " |",
		"|---|" + opts.clis.map(() => "---").join("|") + "|",
		...cases.map((c) => {
			const cells = opts.clis.map((cli) => {
				const r = results.find((x) => x.caseId === c.id && x.cli === cli);
				if (!r) return "n/a";
				return `${r.ok ? "PASS" : "FAIL"} · ${(r.durationMs / 1000).toFixed(1)}s${r.ok ? "" : ` · ${r.error ?? "failed"}`}`;
			});
			return `| ${c.id} | ${cells.join(" | ")} |`;
		}),
		"",
		"## Notes",
		"",
		"- Cost is estimated from tokens at the OpenRouter list price; CLIs don't all report cost.",
		"- Gemini CLI has no OpenAI-compatible provider; it goes through `gemini-openrouter-shim.ts` to the same OpenRouter model.",
		"",
	];
	writeFileSync(join(runDir, "summary.md"), lines.join("\n"));
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (!process.env.OPENROUTER_API_KEY) {
		console.error("OPENROUTER_API_KEY is required");
		process.exit(2);
	}
	let cases = loadCases(opts.cases);
	if (opts.only) cases = cases.filter((c) => opts.only!.includes(c.id));
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join(opts.outRoot, `clean-${stamp}`);
	mkdirSync(runDir, { recursive: true });
	for (const c of cases) mkdirSync(join(runDir, c.id), { recursive: true });
	let shim: ReturnType<typeof startGeminiShim> | null = null;
	if (!opts.dryRun && opts.clis.includes("gemini")) {
		shim = startGeminiShim({
			apiKey: process.env.OPENROUTER_API_KEY!,
			defaultModel: opts.model,
			onRequest: (info) => console.error(`[gemini-shim] ${info.model}`),
		});
		console.error(`gemini shim: ${shim.url}`);
	}
	console.error(`clean compare: ${cases.length} cases x ${opts.clis.length} clis, model=openrouter/${opts.model}`);
	const queue: Array<{ c: Case; cli: Cli }> = [];
	for (const c of cases) for (const cli of opts.clis) queue.push({ c, cli });
	const results: Result[] = [];
	const workers = Array.from({ length: Math.max(1, Math.min(opts.concurrency, queue.length)) }, async () => {
		while (queue.length) {
			const { c, cli } = queue.shift()!;
			console.error(`-> ${c.id} / ${cli}`);
			const r = await runUnit(c, cli, opts, join(runDir, c.id), shim?.url ?? null);
			results.push(r);
			console.error(`  ${r.ok ? "PASS" : "FAIL"} ${r.durationMs}ms${r.error ? ` ${r.error}` : ""}`);
		}
	});
	await Promise.all(workers);
	shim?.stop();
	writeSummary(runDir, cases, results, opts);
	console.error(`summary: ${join(runDir, "summary.md")}`);
}

if (import.meta.main) {
	main().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}
