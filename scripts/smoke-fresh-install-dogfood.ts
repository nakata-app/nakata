#!/usr/bin/env bun

// Fresh-install dogfood for the compiled `svelka` binary. This runs the same
// entrypoint a user runs, from a clean HOME and temp project, against an inline
// OpenAI-compatible mock provider that drives a real Read -> Write tool loop.
// No external network and no real provider key.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createNetServer();
		s.on("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const a = s.address();
			resolve(typeof a === "object" && a ? a.port : 0);
			s.close();
		});
	});
}

function sseChunk(delta: object, finish: string | null, usage?: object): string {
	return `data: ${JSON.stringify({
		id: "fresh-dogfood",
		object: "chat.completion.chunk",
		created: 0,
		model: "mock-model",
		choices: [{ index: 0, delta, finish_reason: finish }],
		...(usage ? { usage } : {}),
	})}\n\n`;
}

function toolCall(id: string, name: string, args: Record<string, unknown>): string {
	return sseChunk(
		{
			tool_calls: [
				{
					index: 0,
					id,
					type: "function",
					function: { name, arguments: JSON.stringify(args) },
				},
			],
		},
		"tool_calls",
		{ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
	);
}

function runProcess(
	command: string,
	args: string[],
	options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

async function main(): Promise<void> {
	const root = process.cwd();
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
		bin?: Record<string, string>;
		scripts?: Record<string, string>;
	};
	const tempRoot = mkdtempSync(join(tmpdir(), "svelka-fresh-"));
	const tempHome = join(tempRoot, "home");
	const tempProject = join(tempRoot, "project");
	const tempBin = join(tempRoot, "svelka");
	const target = join(tempProject, "seed.txt");
	let requestCount = 0;
	let lastToolResult = "";
	let sawReadTool = false;
	let sawWriteTool = false;
	let sawDeliveryWorkflow = false;

	const port = await freePort();
	const server = createServer((req, res) => {
		if (req.method !== "POST" || !(req.url ?? "").includes("/chat/completions")) {
			res.writeHead(404);
			res.end();
			return;
		}
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk) => { raw += chunk; });
		req.on("end", () => {
			requestCount++;
			try {
				const body = JSON.parse(raw) as {
					model?: string;
					tools?: Array<{ function?: { name?: string } }>;
					messages?: Array<{ role?: string; name?: string; content?: unknown }>;
				};
				sawReadTool ||= body.tools?.some((t) => t.function?.name === "Read") ?? false;
				sawWriteTool ||= body.tools?.some((t) => t.function?.name === "Write") ?? false;
				sawDeliveryWorkflow ||= body.messages?.some(
					(m) =>
						m.role === "system" &&
						typeof m.content === "string" &&
						m.content.includes("- delivery-workflow:"),
				) ?? false;
				const toolMessages = body.messages?.filter((m) => m.role === "tool") ?? [];
				if (toolMessages.length > 0) {
					const last = toolMessages[toolMessages.length - 1];
					lastToolResult = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
				}
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				if (body.model === "mock-verifier") {
					res.write(sseChunk({ content: "The write is present in the tool evidence.\nVERDICT: PASS" }, "stop"));
				} else if (toolMessages.length === 0) {
					res.write(toolCall("call_read", "Read", { file_path: "seed.txt" }));
				} else if (toolMessages.length === 1) {
					res.write(toolCall("call_write", "Write", { file_path: "seed.txt", content: "after\n" }));
				} else {
					res.write(sseChunk({ content: "Updated seed.txt to after." }, "stop", {
						prompt_tokens: 120,
						completion_tokens: 8,
						total_tokens: 128,
					}));
				}
				res.write("data: [DONE]\n\n");
				res.end();
			} catch (err) {
				res.writeHead(500);
				res.end(err instanceof Error ? err.message : String(err));
			}
		});
	});

	try {
		check("package bin exposes the unified svelka entrypoint", pkg.bin?.svelka === "bin/svelka.ts");
		check("package bin exposes the Nakata entrypoint", pkg.bin?.nakata === "bin/nakata.ts");
		const buildCommand = pkg.scripts?.build ?? "";
		const buildDefinition = buildCommand.includes("scripts/build-nakata.sh")
			? readFileSync(join(root, "scripts/build-nakata.sh"), "utf8")
			: buildCommand;
		check(
			"package build script compiles the same entrypoint",
			buildCommand.length > 0 &&
				buildDefinition.includes("--compile") &&
				buildDefinition.includes("bin/nakata.ts"),
		);

		const build = spawnSync(
			"bun",
			[
				"build",
				"--compile",
				"--define",
				"process.env.NAKATA_BUILD_REV='dogfood-build'",
				"--define",
				"process.env.NAKATA_BUILD_TIME='dogfood-time'",
				"--outfile",
				tempBin,
				"bin/nakata.ts",
			],
			{ cwd: root, encoding: "utf8" },
		);
		check("compiled binary build exits 0", build.status === 0);
		const version = build.status === 0
			? spawnSync(tempBin, ["--version"], { cwd: root, encoding: "utf8" })
			: null;
		check(
			"compiled binary reports the baked Nakata build fingerprint",
			version?.status === 0 &&
				version.stdout.includes("build dogfood-build") &&
				!version.stdout.includes("not a compiled build"),
		);

		mkdirSync(tempHome, { recursive: true });
		mkdirSync(tempProject, { recursive: true });
		writeFileSync(target, "before\n", "utf8");

		await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
		// Strip inherited Nakata/Svelka/provider env vars so parent shell exports
		// (e.g. NAKATA_PROVIDER, DEEPSEEK_BASE_URL, API keys) cannot hijack the
		// fresh-install binary away from the local mock OpenAI server.
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
		for (const key of Object.keys(cleanEnv)) {
			if (
				key.startsWith("NAKATA_") ||
				key.startsWith("SVELKA_") ||
				key.startsWith("AWS_") ||
				key.startsWith("CLOUDFLARE_") ||
				key.startsWith("CUSTOM_LLM_") ||
				key.endsWith("_API_KEY") ||
				key.endsWith("_API_KEYS") ||
				key.endsWith("_BASE_URL")
			) {
				delete cleanEnv[key];
			}
		}

		const run = await runProcess(
			tempBin,
			[
				"-p",
				"Read seed.txt, then overwrite it with exactly after.",
				// Pin approval with a FLAG, not only the env var: flags outrank
				// settings, so the check cannot silently fall back to "ask" when the
				// installed settings file disagrees with the inherited env.
				"--permission-mode",
				"bypassPermissions",
			],
			{
				cwd: tempProject,
				env: {
					...cleanEnv,
					HOME: tempHome,
					TMPDIR: tmpdir(),
					NAKATA_PROVIDER: "custom",
					SVELKA_PROVIDER: "custom",
					NAKATA_MODEL: "mock-model",
					SVELKA_MODEL: "mock-model",
					NAKATA_VERIFICATION_MODEL: "mock-verifier",
					SVELKA_VERIFICATION_MODEL: "mock-verifier",
					NAKATA_PROVIDER_KEY: "mock-key",
					SVELKA_PROVIDER_KEY: "mock-key",
					CUSTOM_LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
					// A fresh-install test must not inherit the operator's configured
					// fallback chain: it would replace the mock verifier model and make
					// this local, hermetic check depend on the parent shell.
					NAKATA_FALLBACK_MODELS: "",
					SVELKA_FALLBACK_MODELS: "",
					NAKATA_PERMISSION_MODE: "bypassPermissions",
					SVELKA_PERMISSION_MODE: "bypassPermissions",
					NAKATA_MAX_TURNS: "6",
					SVELKA_MAX_TURNS: "6",
					NAKATA_MEMORY_PER_TURN: "0",
					SVELKA_MEMORY_PER_TURN: "0",
					NAKATA_MEMORY_WRITEBACK: "0",
					SVELKA_MEMORY_WRITEBACK: "0",
					NAKATA_MEMORY_FEEDBACK: "0",
					SVELKA_MEMORY_FEEDBACK: "0",
				},
			},
		);

		const combined = `${run.stdout ?? ""}${run.stderr ?? ""}`;
		if (run.status !== 0) {
			console.error(`  binary exit diagnostics:\n${combined.trim() || "(no output)"}`);
		}
		check("fresh binary headless run exits 0", run.status === 0);
		check("mock provider received multiple model calls", requestCount >= 3);
		check("compiled binary exposed Read and Write tools to the provider", sawReadTool && sawWriteTool);
		check("compiled binary advertised delivery-workflow to the model", sawDeliveryWorkflow);
		// Under a loaded machine the child can exit before its write is visible to
		// this process; poll briefly instead of asserting on a single read.
		let written = readFileSync(target, "utf8");
		for (let i = 0; i < 20 && written !== "after\n"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			written = readFileSync(target, "utf8");
		}
		if (written !== "after\n") {
			console.error(`  write diagnostics: target=${target} cwd=${process.cwd()} content=${JSON.stringify(written)}`);
			const listing = readdirSync(tempRoot).join(",");
			console.error(`  temp root entries: ${listing}`);
			console.error(`  child output: ${combined.trim().slice(0, 1500) || "(empty)"}`);
			console.error(`  last tool result: ${lastToolResult.slice(0, 800) || "(none)"}`);
		}
		check("fresh project file was overwritten by the real Write tool", written === "after\n");
		check("final assistant text reached stdout", combined.includes("Updated seed.txt to after."));
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tempRoot, { recursive: true, force: true });
	}

	console.error(`\nsmoke-fresh-install-dogfood: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
