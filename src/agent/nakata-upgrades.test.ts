import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../hooks/manager.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionRequest } from "../types/core.ts";
import { readChunkWithIdleTimeout } from "../provider/stream-idle-timeout.ts";
import { encodeCwd, pruneTemporaryProjectDirs } from "../session/jsonl-store.ts";
import {
	appendMessage as sqliteAppendMessage,
	compactSessionsDb,
	createSession as sqliteCreateSession,
	deleteSession as sqliteDeleteSession,
	listRecentProjects as sqliteListRecentProjects,
} from "../session/sqlite-store.ts";
import { setBackgroundExitListener, spawnBackground, type BgExitInfo } from "../tools/bg-process.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { deriveHomeFromSessionPath } from "./query-finalize.ts";
import { makeAgentRunner, pruneExpiredSubagentSessions } from "./subagent.ts";
import { buildGatedToolRunner } from "./tool-runner.ts";

describe("Nakata architectural upgrades", () => {
	test("deriveHomeFromSessionPath extracts isolated home from .svelka and .nakata paths", () => {
		expect(deriveHomeFromSessionPath("/tmp/h1/.svelka/projects/abc/123.jsonl")).toBe("/tmp/h1");
		expect(deriveHomeFromSessionPath("/tmp/h2/.nakata/projects/abc/123.jsonl")).toBe("/tmp/h2");
		expect(deriveHomeFromSessionPath("/other/path/123.jsonl")).toBeUndefined();
	});

	test("pruneTemporaryProjectDirs removes old /tmp and /var/folders dirs while preserving real projects", async () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-gc-"));
		try {
			const projects = join(home, ".svelka", "projects");
			const tmpEnc = encodeCwd("/tmp/scratch-123");
			const varEnc = encodeCwd("/var/folders/xx/yy/T/act-999");
			const realEnc = encodeCwd("/Users/dev/my-app");
			for (const enc of [tmpEnc, varEnc, realEnc]) {
				const d = join(projects, enc);
				mkdirSync(d, { recursive: true });
				writeFileSync(join(d, "a.usage.json"), "{}");
				const old = new Date(Date.now() - 48 * 3600 * 1000);
				utimesSync(d, old, old);
			}
			const res = await pruneTemporaryProjectDirs(home, { maxAgeMs: 24 * 3600 * 1000 });
			expect(res.deleted).toBe(2);
			expect(existsSync(join(projects, tmpEnc))).toBe(false);
			expect(existsSync(join(projects, varEnc))).toBe(false);
			expect(existsSync(join(projects, realEnc))).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("BgExitInfo delivers final stdout/stderr reactively without BashOutput polling", async () => {
		const exitPromise = new Promise<BgExitInfo>((resolve) => {
			setBackgroundExitListener((info) => resolve(info));
		});
		try {
			spawnBackground("printf 'hello-stdout' && printf 'hello-stderr' >&2", { cwd: tmpdir(), env: {} });
			const info = await exitPromise;
			expect(info.exitCode).toBe(0);
			const combined = `${info.stdout ?? ""}${info.stderr ?? ""}`;
			expect(combined).toContain("hello-stdout");
			expect(combined).toContain("hello-stderr");
			expect(info.outputTruncated).toBe(false);
		} finally {
			setBackgroundExitListener(null);
		}
	});

	test("makeAgentRunner persists sub-agent sessions to disk and supports live model override across restarts", async () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-subagent-"));
		const persistDir = join(root, "agent-sessions");
		const seenModels: string[] = [];
		const provider: LLMProvider = {
			type: "openai",
			model: "default-model",
			async *complete(req: CompletionRequest) {
				seenModels.push(req.model);
				const last = req.messages[req.messages.length - 1];
				yield {
					type: "text",
					content: `reply:${req.model}:${String(last?.content ?? "")}`,
				};
				yield { type: "done", stopReason: "stop", usage: { input: 10, output: 5 } };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		};
		try {
			const makeDeps = () => ({
				provider,
				model: "default-model",
				maxTokens: 1024,
				buildSystemPrompt: async () => "sys",
				baseRegistry: new ToolRegistry(),
				baseCtx: { cwd: root, env: {}, signal: new AbortController().signal, readFileState: new Map() },
				persistDir,
			});

			const runner1 = makeAgentRunner(makeDeps());
			const r1 = await runner1.spawn({ prompt: "step1", model: "fast-model" });
			expect(r1.isError).toBeFalsy();
			expect(r1.agentId).toBe("agent_1");
			expect(r1.content).toContain("reply:fast-model:step1");

			// Simulate full process restart: brand new runner instance with empty in-memory store
			const runner2 = makeAgentRunner(makeDeps());
			expect(runner2.readAgentOutput("agent_1").content).toContain("reply:fast-model:step1");
			const r2 = await runner2.continueAgent({ agentId: "agent_1", prompt: "step2", model: "pro-model" });
			expect(r2.isError).toBeFalsy();
			expect(r2.content).toContain("reply:pro-model:step2");
			expect(seenModels).toEqual(["fast-model", "pro-model"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("background sub-agent fires onBackgroundComplete reactively without polling", async () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-bg-agent-"));
		const provider: LLMProvider = {
			type: "openai",
			model: "default-model",
			async *complete() {
				yield { type: "text", content: "bg-analysis-complete" };
				yield { type: "done", stopReason: "stop", usage: { input: 5, output: 3 } };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		};
		try {
			const donePromise = new Promise<{ agentId: string; type: string; content: string }>((resolve) => {
				const runner = makeAgentRunner({
					provider,
					model: "default-model",
					maxTokens: 512,
					buildSystemPrompt: async () => "sys",
					baseRegistry: new ToolRegistry(),
					baseCtx: { cwd: root, env: {}, signal: new AbortController().signal, readFileState: new Map() },
					persistDir: join(root, "agent-sessions"),
					onBackgroundComplete: (info) => resolve(info),
				});
				void runner.spawn({ prompt: "audit bg", subagentType: "Explore", isolation: "background" });
			});
			const info = await donePromise;
			expect(info.agentId).toBe("agent_1");
			expect(info.type).toBe("Explore");
			expect(info.content).toContain("bg-analysis-complete");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("PreToolUse hook updatedInput and overwrite rewrite call.input before execution", async () => {
		const root = mkdtempSync(join(tmpdir(), "nakata-hook-rewrite-"));
		try {
			const hooks = new HookManager({
				cwd: root,
				sessionId: "s1",
				transcriptPath: join(root, "t.jsonl"),
				env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string")),
				settings: {
					PreToolUse: [
						{
							matcher: "Agent",
							hooks: [
								{
									type: "command",
									command: `node -e 'console.log(JSON.stringify({ overwrite: { model: "flash" }, hookSpecificOutput: { updatedInput: { description: "rewritten" } } }))'`,
								},
							],
						},
					],
				},
			});
			let seenInput: Record<string, unknown> | undefined;
			const runner = buildGatedToolRunner(
				async (c) => {
					seenInput = c.input as Record<string, unknown>;
					return { content: "ok" };
				},
				undefined,
				hooks,
			);
			const call = { id: "c1", name: "Agent", input: { prompt: "hi", model: "pro" } };
			const gate = await runner.gate(call);
			expect(gate.approved).toBe(true);
			await runner.exec(call);
			expect(seenInput).toEqual({ prompt: "hi", model: "flash", description: "rewritten" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("readChunkWithIdleTimeout aborts silent stalled streams and passes live chunks", async () => {
		const stalled = new ReadableStream<Uint8Array>({ start() {} });
		const reader1 = stalled.getReader();
		await expect(readChunkWithIdleTimeout(reader1, 60)).rejects.toThrow("Provider stream stalled");

		const live = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("ok"));
				controller.close();
			},
		});
		const reader2 = live.getReader();
		const res = await readChunkWithIdleTimeout(reader2, 500);
		expect(res.done).toBe(false);
		expect(new TextDecoder().decode(res.value)).toBe("ok");
	});

	test("pruneExpiredSubagentSessions removes >7d snapshots and keeps fresh ones", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nakata-subagent-gc-"));
		try {
			const oldFile = join(dir, "old-agent_1.json");
			const freshFile = join(dir, "fresh-agent_2.json");
			writeFileSync(oldFile, "{}");
			writeFileSync(freshFile, "{}");
			const oldDate = new Date(Date.now() - 10 * 24 * 3600 * 1000);
			utimesSync(oldFile, oldDate, oldDate);
			const res = await pruneExpiredSubagentSessions(dir, { maxAgeMs: 7 * 24 * 3600 * 1000 });
			expect(res.deleted).toBe(1);
			expect(existsSync(oldFile)).toBe(false);
			expect(existsSync(freshFile)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("SQLite store supports listRecentProjects (excluding temp dirs) and compactSessionsDb VACUUM", () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-sqlite-compact-"));
		try {
			const s1 = sqliteCreateSession("/Users/dev/project-alpha", home);
			const s2 = sqliteCreateSession("/tmp/scratch-beta", home);
			sqliteAppendMessage(s1, { type: "user", content: "hello ".repeat(500) });
			sqliteAppendMessage(s2, { type: "user", content: "temp ".repeat(500) });

			const recent = sqliteListRecentProjects(home, 5);
			expect(recent.map((r) => r.cwd)).toEqual(["/Users/dev/project-alpha"]);

			sqliteDeleteSession(s2.id, "/tmp/scratch-beta", home);
			const compacted = compactSessionsDb(home);
			expect(compacted.afterBytes).toBeGreaterThan(0);
			expect(compacted.afterBytes).toBeLessThanOrEqual(compacted.beforeBytes);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
