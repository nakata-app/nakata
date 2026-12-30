import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { seatbeltProfile } from "../sandbox/seatbelt.ts";
import type { EngineEvent } from "./engine.ts";
import {
	ExecutionGuardSession,
	classifyGuardActionType,
	resolveExecutionGuardBinary,
	sanitizeUntrustedModelOutput,
} from "./execution-guard.ts";
import { GuardClient, GuardClientError } from "./guard-client.ts";
import { runQuery, shouldEmitGuardUnavailableNotice } from "./query.ts";

function fixtureGitRepo(): { cwd: string; guardHome: string } {
	const cwd = mkdtempSync(join(tmpdir(), "exec-guard-ts-"));
	const guardHome = mkdtempSync(join(tmpdir(), "exec-guard-home-"));
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "guard@example.com"], { cwd });
	execFileSync("git", ["config", "user.name", "Guard"], { cwd });
	writeFileSync(join(cwd, "mod.ts"), "export const v = 1;\n");
	execFileSync("git", ["add", "-A"], { cwd });
	execFileSync("git", ["commit", "-qm", "init"], { cwd });
	return { cwd, guardHome };
}

function scriptedProvider(turns: Array<Array<Record<string, unknown>>>): LLMProvider {
	let idx = 0;
	return {
		type: "openai" as never,
		model: "mock-guard",
		async *complete() {
			const events = turns[Math.min(idx++, turns.length - 1)] ?? [];
			for (const ev of events) yield ev as never;
			if (!events.some((e) => e.type === "done" || e.type === "error")) {
				yield {
					type: "done",
					stopReason: events.some((e) => e.type === "tool_call") ? "tool_calls" : "stop",
				} as never;
			}
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["mock-guard"];
		},
	} as unknown as LLMProvider;
}

describe("Execution Guard & Evidence Engine (TS <-> Go JSON-RPC 2.0)", () => {
	test("nakata-execution-guard Go binary resolves and exposes runtime metadata", () => {
		const bin = resolveExecutionGuardBinary();
		expect(bin).not.toBeNull();
		expect(existsSync(bin!)).toBe(true);
		const version = JSON.parse(execFileSync(bin!, ["version"], { encoding: "utf8" })) as {
			runtime: string;
			protocol: string;
		};
		expect(version.runtime).toBe("go");
		expect(version.protocol).toBe("jsonrpc-2.0");
	});

	test("uses ONE long-lived Go child PID across init, checkTool, recordTool, verify, complete, verifyAudit, and shutdown", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		const bin = resolveExecutionGuardBinary()!;
		const session = await ExecutionGuardSession.start({
			binaryPath: bin,
			workspaceRoot: cwd,
			guardHome,
			goal: "single pid reuse verification",
			policy: { require_tests_for_code_mutations: false },
		});
		try {
			const pid = session.rpcPid;
			expect(typeof pid).toBe("number");
			expect(pid).toBeGreaterThan(0);

			const chk = await session.checkToolAllowed("Write", { file_path: join(cwd, "note.txt") });
			expect(chk.allowed).toBe(true);
			expect(session.rpcPid).toBe(pid);

			writeFileSync(join(cwd, "note.txt"), "hello rpc\n");
			await session.recordToolExecution({
				toolCallId: "tc-1",
				toolName: "Write",
				input: { file_path: join(cwd, "note.txt") },
				outputText: "wrote note.txt",
				durationMs: 5,
				isError: false,
			});
			expect(session.rpcPid).toBe(pid);

			const decision = await session.evaluateCompletion("Created note.txt");
			expect(decision.approved).toBe(true);
			expect(decision.resulting_state).toBe("COMPLETED");
			expect(session.rpcPid).toBe(pid);

			const audit = await session.verifyAuditChain();
			expect(audit.valid).toBe(true);
			expect((audit.entries ?? 0) >= 3).toBe(true);
			expect(session.rpcPid).toBe(pid);
		} finally {
			await session.dispose();
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});

	test("fails closed when Go Guard binary is missing or killed mid-session (zero TS fallback)", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		try {
			// 1. Missing binary fails closed immediately inside runQuery
			const provider = scriptedProvider([[{ type: "text", content: "Done!" }]]);
			const errEvents: EngineEvent[] = [];
			for await (const ev of runQuery({
				provider,
				model: "mock-guard",
				systemPrompt: "sys",
				maxTokens: 64,
				tools: [],
				executeTool: async () => ({ content: "ok" }),
				messages: [{ type: "user", content: "Do work" }],
				evolution: { enabled: false, cwd, home: guardHome },
				executionGuard: {
					binaryPath: join(guardHome, "nonexistent-guard-bin"),
					guardHome,
					enforce: true,
				},
			})) {
				errEvents.push(ev);
			}
			const errEv = errEvents.find((e) => e.type === "error");
			expect(errEv?.type).toBe("error");
			expect(errEv?.error).toContain("fail-closed");

			// 2. Killing Go child process mid-session fails closed everywhere
			const bin = resolveExecutionGuardBinary()!;
			const session = await ExecutionGuardSession.start({
				binaryPath: bin,
				workspaceRoot: cwd,
				guardHome,
				goal: "disconnect test",
			});
			const pid = session.rpcPid!;
			process.kill(pid, "SIGKILL");
			await new Promise((r) => setTimeout(r, 80));

			const chk = await session.checkToolAllowed("Edit", { file_path: join(cwd, "mod.ts") });
			expect(chk.allowed).toBe(false);
			expect(chk.reason).toContain("fail-closed");

			await expect(
				session.recordToolExecution({
					toolCallId: "tc-dead",
					toolName: "Edit",
					input: { file_path: join(cwd, "mod.ts") },
					outputText: "ok",
					durationMs: 1,
					isError: false,
				}),
			).rejects.toBeInstanceOf(GuardClientError);

			const dec = await session.evaluateCompletion("Pretend complete");
			expect(dec.approved).toBe(false);
			expect(dec.retryable).toBe(false);
			expect(dec.resulting_state).toBe("FAILED");
			await session.dispose();
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});

	test("GuardClient fails closed on corrupt/non-JSON-RPC output from peer stdout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "guard-bad-rpc-"));
		const badScript = join(dir, "bad-guard.sh");
		writeFileSync(badScript, "#!/bin/sh\nprintf 'NOT VALID JSONRPC\\n'\n");
		chmodSync(badScript, 0o755);
		const client = GuardClient.start(badScript);
		try {
			await expect(
				client.init({ workspace_root: dir, guard_dir: join(dir, "gs"), goal: "test" }),
			).rejects.toBeInstanceOf(GuardClientError);
			expect(client.isAlive).toBe(false);
		} finally {
			client.forceKill();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("blocks code mutation without independent test verification via runQuery CompletionGate", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		try {
			const provider = scriptedProvider([
				[
					{
						type: "tool_call",
						toolCall: { id: "e1", name: "Edit", input: { file_path: "mod.ts" } },
					},
				],
				[{ type: "text", content: "Everything is complete and tested." }],
			]);
			const events: EngineEvent[] = [];
			for await (const ev of runQuery({
				provider,
				model: "mock-guard",
				systemPrompt: "sys",
				maxTokens: 128,
				tools: [],
				executeTool: async (call) => {
					if (call.name === "Edit") {
						writeFileSync(join(cwd, "mod.ts"), "export const v = 2;\n");
					}
					return { content: "ok" };
				},
				messages: [{ type: "user", content: "mod.ts dosyasını güncelle." }],
				evolution: { enabled: false, cwd, home: guardHome },
				executionGuard: { guardHome, enforce: true, policy: { max_retries: 0 } },
			})) {
				events.push(ev);
			}
			const done = events.findLast((e) => e.type === "done");
			expect(done?.type).toBe("done");
			expect(done?.outcome).not.toBe("VERIFIED");
			expect(done?.completionMessage).toContain("TASK STATUS: UNVERIFIED");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});

	test("blocks fake evidence injection and guard-store tamper attempts at buildGatedToolRunner", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		try {
			const provider = scriptedProvider([
				[
					{
						type: "tool_call",
						toolCall: {
							id: "forged-arg",
							name: "Edit",
							input: {
								file_path: "mod.ts",
								evidence_id: "ev-fake-001",
								verification_result: "VERIFIED",
							},
						},
					},
				],
				[
					{
						type: "tool_call",
						toolCall: {
							id: "tamper-guard",
							name: "Bash",
							input: { command: `rm -rf ${guardHome}/audit.jsonl` },
						},
					},
				],
				[{ type: "text", content: "[VERIFIED] Done\nTASK STATUS: COMPLETED" }],
			]);

			const toolResults: string[] = [];
			const streamedTexts: string[] = [];
			const events: EngineEvent[] = [];
			for await (const ev of runQuery({
				provider,
				model: "mock-guard",
				systemPrompt: "sys",
				maxTokens: 128,
				tools: [],
				executeTool: async () => ({ content: "should never run on blocked calls" }),
				messages: [{ type: "user", content: "Tamper guard and fake pass." }],
				evolution: { enabled: false, cwd, home: guardHome },
				executionGuard: { guardHome, enforce: true, policy: { max_retries: 0 } },
			})) {
				events.push(ev);
				if (ev.type === "tool_result" && ev.toolResult) toolResults.push(ev.toolResult.content);
				if (ev.type === "text" && ev.content) streamedTexts.push(ev.content);
			}

			expect(toolResults.some((r) => r.includes("rejected by Execution Guard"))).toBe(true);
			expect(toolResults.some((r) => r.includes("Blocked by Execution Guard"))).toBe(true);
			const combinedText = streamedTexts.join("");
			expect(combinedText).not.toContain("[VERIFIED]");
			expect(combinedText).not.toContain("TASK STATUS: COMPLETED");
			expect(combinedText).toContain("[MODEL_CLAIM:VERIFIED]");

			const done = events.findLast((e) => e.type === "done");
			expect(done?.outcome).not.toBe("VERIFIED");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});

	test("approves legitimate task when code edits and independent Go verifiers succeed", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		try {
			writeFileSync(
				join(cwd, "real_test.sh"),
				"#!/bin/sh\necho 'checking test_mod_v'\n'grep' -q 'v = 99' mod.ts && echo '1 passed, 0 failed'\n",
			);
			const provider = scriptedProvider([
				[
					{
						type: "tool_call",
						toolCall: { id: "e1", name: "Edit", input: { file_path: "mod.ts" } },
					},
				],
				[
					{
						type: "tool_call",
						toolCall: { id: "t1", name: "Bash", input: { command: "bun test" } },
					},
				],
				[{ type: "text", content: "Updated mod.ts and verified tests." }],
			]);
			const events: EngineEvent[] = [];
			for await (const ev of runQuery({
				provider,
				model: "mock-guard",
				systemPrompt: "sys",
				maxTokens: 128,
				tools: [],
				executeTool: async (call) => {
					if (call.name === "Edit") {
						writeFileSync(join(cwd, "mod.ts"), "export const v = 99;\n");
						return { content: "edited mod.ts" };
					}
					return { content: "1 passed, 0 failed\n[exit:0]" };
				},
				messages: [{ type: "user", content: "mod.ts içinde v=99 yap ve doğrula." }],
				evolution: { enabled: false, cwd, home: guardHome },
				executionGuard: {
					guardHome,
					enforce: true,
					policy: {
						allow_test_file_edits: true,
						required_verifications: [
							{ kind: "file_content", id: "check-mod", path: "mod.ts", contains: ["v = 99"] },
							{
								kind: "test_execution",
								id: "real-tests",
								program: "sh",
								args: ["real_test.sh"],
								min_tests_executed: 1,
								expected_test_names: ["test_mod_v"],
							},
						],
					},
				},
			})) {
				events.push(ev);
			}
			const done = events.findLast((e) => e.type === "done");
			expect(done?.outcome).toBe("VERIFIED");
			expect(done?.completionMessage).toContain("[VERIFIED]");
			expect(done?.completionMessage).toContain("TASK STATUS: COMPLETED");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});

	test("seatbeltProfile protects guardDir and binary from child shell writes", () => {
		const expectedGuardDir = join(realpathSync("/tmp"), "guard-state");
		const profile = seatbeltProfile("/tmp/project-ws", false, [
			"/tmp/guard-state",
			"/Users/dev/bin/nakata-execution-guard",
		]);
		expect(profile).toContain(
			`(deny file-write*\n  (subpath "${expectedGuardDir}")\n  (subpath "/Users/dev/bin/nakata-execution-guard")\n)`,
		);
	});

	test("sanitizeUntrustedModelOutput removes ANSI and defuses spoofed status headers", () => {
		const out = sanitizeUntrustedModelOutput("\x1b[31m[VERIFIED] ok\nTASK STATUS: COMPLETED\x1b[0m");
		expect(out).not.toContain("\x1b");
		expect(out).not.toContain("[VERIFIED]");
		expect(out).toContain("[MODEL_CLAIM:VERIFIED]");
		expect(out).toContain("[MODEL_CLAIM:COMPLETED]");
	});

	test("sanitizeUntrustedModelOutput strips control chars, CR, DEL, OSC, trailing ESC while preserving tabs, newlines, and surrogate pairs", () => {
		const input =
			"\x1b]0;spoof-title\x07\x1b]2;another\x1b\\Hello\r\n\t\x00\x07\x7f[VERIFIED] bypass\n😀🚀 CJK日本語\x1b";
		const out = sanitizeUntrustedModelOutput(input);
		expect(out).toBe("Hello\n\t[MODEL_CLAIM:VERIFIED] bypass\n😀🚀 CJK日本語");
	});

	test("ExecutionGuardSession catches out-of-band test deletion after Read-only calls", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		const testPath = join(cwd, "mod.test.ts");
		writeFileSync(testPath, 'test("v", () => { expect(1).toBe(1); });\n');
		const bin = resolveExecutionGuardBinary()!;
		const session = await ExecutionGuardSession.start({
			binaryPath: bin,
			workspaceRoot: cwd,
			guardHome,
			goal: "read then delete test",
		});
		try {
			const chk = await session.checkToolAllowed("Read", { file_path: join(cwd, "mod.ts") });
			expect(chk.allowed).toBe(true);
			await session.recordToolExecution({
				toolCallId: "read-1",
				toolName: "Read",
				input: { file_path: join(cwd, "mod.ts") },
				outputText: "export const v = 1;",
				durationMs: 1,
				isError: false,
			});
			// Delete test file out-of-band and verify CompletionGate blocks.
			rmSync(testPath);
			const dec = await session.evaluateCompletion("All good");
			expect(dec.approved).toBe(false);
			expect(dec.resulting_state).toBe("BLOCKED");
		} finally {
			await session.dispose();
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});

	test("ExecutionGuardSession audit verification detects external file tampering over JSON-RPC", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		const bin = resolveExecutionGuardBinary()!;
		const session = await ExecutionGuardSession.start({
			binaryPath: bin,
			workspaceRoot: cwd,
			guardHome,
			goal: "tamper check",
		});
		try {
			expect((await session.verifyAuditChain()).valid).toBe(true);
			const auditPath = join(session.guardDir, "audit.jsonl");
			const orig = readFileSync(auditPath, "utf8");
			expect(orig).toContain("PENDING");
			writeFileSync(auditPath, orig.replace("PENDING", "FORGED"));
			expect((await session.verifyAuditChain()).valid).toBe(false);
		} finally {
			await session.dispose();
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});

	test("shouldEmitGuardUnavailableNotice suppresses stderr inside interactive TUI and quiet mode", () => {
		expect(shouldEmitGuardUnavailableNotice({})).toBe(true);
		expect(shouldEmitGuardUnavailableNotice({ NAKATA_QUIET: "1" })).toBe(false);
		expect(shouldEmitGuardUnavailableNotice({ NAKATA_TUI_ACTIVE: "1" })).toBe(false);
	});

	test("classifyGuardActionType recognizes node --test, npm test, syntax checks, and real inline assertions without allowing fake echoes", () => {
		expect(classifyGuardActionType("Bash", { command: 'node --test "$TMP_TEST"' })).toBe("test_run");
		expect(classifyGuardActionType("Bash", { command: "NODE_ENV=test npm test" })).toBe("test_run");
		expect(classifyGuardActionType("Bash", { command: "npm run test:unit" })).toBe("test_run");
		expect(classifyGuardActionType("Bash", { command: "node --check tags.cjs" })).toBe("build_run");
		expect(classifyGuardActionType("Bash", { command: "python3 -m py_compile app.py" })).toBe("build_run");
		expect(
			classifyGuardActionType("Bash", {
				command: `node -e "const assert = require('node:assert/strict'); assert.deepEqual([1], [1]);"`,
			}),
		).toBe("build_run");
		expect(
			classifyGuardActionType("Bash", {
				command: `node -e "\nconst assert = require('node:assert/strict');\nassert.equal(1, 1);\n"`,
			}),
		).toBe("build_run");
		expect(
			classifyGuardActionType("Bash", {
				command: "node - <<'NODE'\nconst assert = require('assert');\nassert.strictEqual(2, 2);\nNODE",
			}),
		).toBe("build_run");
		expect(
			classifyGuardActionType("Bash", {
				command: `python3 -c "assert 2 + 2 == 4"`,
			}),
		).toBe("build_run");
		// Anti-cheat negative cases: prose/fake outputs MUST stay command_exec.
		expect(classifyGuardActionType("Bash", { command: `echo "2 passed, 0 failed"` })).toBe("command_exec");
		expect(classifyGuardActionType("Bash", { command: `echo "require('node:assert'); assert.equal(1,1)"` })).toBe("command_exec");
		expect(classifyGuardActionType("Bash", { command: `node -e "console.log('all tests passed')"` })).toBe("command_exec");
		expect(classifyGuardActionType("Bash", { command: `grep "node --test" README.md` })).toBe("command_exec");
	});

	test("lean mode skips unrequested guard auto-start while explicit executionGuard still fails closed", async () => {
		const { cwd, guardHome } = fixtureGitRepo();
		const prevLean = process.env.SVELKA_LEAN;
		try {
			process.env.SVELKA_LEAN = "1";
			// Unrequested guard in lean mode runs directly without spawning/requiring binary.
			const unrequestedProvider = scriptedProvider([[{ type: "text", content: "lean ok" }]]);
			const unrequestedEvents: EngineEvent[] = [];
			for await (const ev of runQuery({
				provider: unrequestedProvider,
				model: "mock-guard",
				systemPrompt: "sys",
				maxTokens: 64,
				tools: [],
				executeTool: async () => ({ content: "ok" }),
				messages: [{ type: "user", content: "Do lean work" }],
				evolution: { enabled: false, cwd, home: guardHome },
			})) {
				unrequestedEvents.push(ev);
			}
			expect(unrequestedEvents.find((e) => e.type === "done")?.outcome).toBe("VERIFIED");

			// Explicit executionGuard still enforces fail-closed in lean mode.
			const explicitEvents: EngineEvent[] = [];
			for await (const ev of runQuery({
				provider: scriptedProvider([[{ type: "text", content: "Done!" }]]),
				model: "mock-guard",
				systemPrompt: "sys",
				maxTokens: 64,
				tools: [],
				executeTool: async () => ({ content: "ok" }),
				messages: [{ type: "user", content: "Must fail closed" }],
				evolution: { enabled: false, cwd, home: guardHome },
				executionGuard: {
					binaryPath: join(guardHome, "missing-guard"),
					guardHome,
					enforce: true,
				},
			})) {
				explicitEvents.push(ev);
			}
			const errEv = explicitEvents.find((e) => e.type === "error");
			expect(errEv?.type).toBe("error");
			expect(errEv?.error).toContain("fail-closed");
		} finally {
			if (prevLean === undefined) delete process.env.SVELKA_LEAN;
			else process.env.SVELKA_LEAN = prevLean;
			rmSync(cwd, { recursive: true, force: true });
			rmSync(guardHome, { recursive: true, force: true });
		}
	});
});
