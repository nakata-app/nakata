import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { evolutionStorePaths } from "../evolution/store.ts";

const HEADLESS_ENTRY = join(import.meta.dir, "headless.ts");
const REPO_ROOT = join(import.meta.dir, "../..");

function runHeadlessWithMockServer(
	home: string,
	args: string[],
	extraEnv: Record<string, string | undefined> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	const server = Bun.serve({
		port: 0,
		fetch() {
			const sse = [
				`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
				`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } })}\n\n`,
				"data: [DONE]\n\n",
			].join("");
			return new Response(sse, { headers: { "content-type": "text/event-stream" } });
		},
	});
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined) env[k] = v;
	}
	delete env.SVELKA_EVOLUTION;
	delete env.SVELKA_LEAN;
	delete env.NAKATA_LEAN;
	delete env.SVELKA_RUNTIME_HOME;
	delete env.NAKATA_RUNTIME_HOME;
	delete env.SVELKA_PROFILE;
	delete env.NAKATA_PROFILE;
	env.HOME = home;
	env.OPENAI_API_KEY = "sk-test-fake";
	env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
	env.SVELKA_COMPILE_INSTRUCTIONS = "0";
	env.SVELKA_NO_WARMUP = "1";
	for (const [k, v] of Object.entries(extraEnv)) {
		if (v === undefined) delete env[k];
		else env[k] = v;
	}

	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			["run", HEADLESS_ENTRY, ...args, "--model", "gpt-4o", "--max-turns", "1", "-p", "hi"],
			{
				cwd: REPO_ROOT,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += String(d);
		});
		child.stderr.on("data", (d) => {
			stderr += String(d);
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
		child.on("close", (status) => {
			clearTimeout(timer);
			server.stop(true);
			resolve({ status, stdout, stderr });
		});
	});
}

describe("headless --lean evolution control", () => {
	test("--lean skips evolution persistence by default", async () => {
		const home = mkdtempSync(join(tmpdir(), "headless-lean-evo-off-"));
		try {
			const res = await runHeadlessWithMockServer(home, ["--lean"]);
			expect(res.status).toBe(0);
			expect(existsSync(evolutionStorePaths(home).events)).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("--lean honors explicit SVELKA_EVOLUTION=on opt-in", async () => {
		const home = mkdtempSync(join(tmpdir(), "headless-lean-evo-on-"));
		try {
			const res = await runHeadlessWithMockServer(home, ["--lean"], {
				SVELKA_EVOLUTION: "on",
			});
			expect(res.status).toBe(0);
			const eventsPath = evolutionStorePaths(home).events;
			expect(existsSync(eventsPath)).toBe(true);
			expect(readFileSync(eventsPath, "utf8").trim().split("\n")).toHaveLength(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
