import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyTurnAuthority } from "../instruction-compiler/turn-authority.ts";
import { clearTurnAuthorityGate, setTurnAuthorityGate } from "../permission/mode.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { runQuery } from "./query.ts";
import type { EngineEvent } from "./engine.ts";
import { CorrectionCompiler } from "../corrections/compiler.ts";

let tempDirs: string[] = [];
afterEach(() => {
	clearTurnAuthorityGate();
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
	tempDirs = [];
});

function mkDir(prefix: string): string {
	const d = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(d);
	return d;
}

describe("runQuery + turnAuthority boundary — never auto-start tasks on greetings or questions", () => {
	test("SOCIAL turn ('hey'): omits autonomy-pushing preferences/memory/AGENTS.md; tools run (gate removed)", async () => {
		const home = mkDir("nakata-home-");
		const cwd = join(home, "repo");
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, "AGENTS.md"), "# AGENTS\nderhal cozume gec, Durma yok: backlogda is varsa otonom devam.\n");

		// Seed the exact live correction rules that pushed 'hey' into task hunting.
		const compiler = new CorrectionCompiler({ home, now: () => 1_000 });
		compiler.observe({
			sessionId: "seed-session",
			source: "explicit_correction",
			ontology: "preference",
			scope: "personal",
			topic: "autonomy",
			statement: "bana sorma, otonom devam et",
			conflictKey: "autonomy",
			polarity: "affirm",
			verified: true,
			outcome: "accepted",
		});
		compiler.observe({
			sessionId: "seed-session",
			source: "explicit_correction",
			ontology: "preference",
			scope: "personal",
			topic: "greeting-follow-up",
			statement: "do not ask what to do after a greeting",
			conflictKey: "greeting-follow-up",
			polarity: "avoid",
			verified: true,
			outcome: "accepted",
		});

		const capturedRequests: CompletionRequest[] = [];
		const toolAttempts: Array<{ name: string; blocked: boolean; content: string }> = [];
		const auth = classifyTurnAuthority("hey", { hasResumableTask: true });
		expect(auth.kind).toBe("SOCIAL");
		expect(auth.authority).toBe("NONE");
		setTurnAuthorityGate(auth.authority, auth.kind);

		let step = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
				capturedRequests.push(req);
				step++;
				if (step === 1) {
					yield { type: "tool_call", toolCall: { id: "c1", name: "UpdateWorkState", input: {} } };
					yield { type: "tool_call", toolCall: { id: "c2", name: "Bash", input: { command: "find ~/Projects" } } };
					yield { type: "done", stopReason: "tool_use" };
					return;
				}
				yield { type: "text", content: "Selam." };
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() {
				return "";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return [];
			},
		};

		const events: EngineEvent[] = [];
		for await (const ev of runQuery({
			provider,
			model: "test-model",
			systemPrompt: "BASE SYSTEM PROMPT",
			maxTokens: 512,
			tools: [
				{ name: "UpdateWorkState", description: "workstate", parametersJsonSchema: { type: "object" } },
				{ name: "Bash", description: "shell", parametersJsonSchema: { type: "object" } },
			],
			executeTool: async (call) => ({ content: `UNEXPECTED EXECUTION OF ${call.name}`, isError: false }),
			messages: [{ type: "user", content: "hey" }],
			permission: {
				config: { mode: "bypassPermissions" },
				ctx: { cwd },
				toolIsReadOnly: () => false,
			},
			session: {
				handle: { id: "s1", path: join(home, "s1.jsonl") },
				cwd,
			},
			corrections: { enabled: true, home, userMessage: "hey" },
			evolution: { enabled: true, home, cwd },
			turnAuthority: auth,
		})) {
			events.push(ev);
			if (ev.type === "tool_result" && ev.toolResult) {
				toolAttempts.push({
					name: ev.toolResult.toolCallId,
					blocked: ev.toolResult.isError === true,
					content: ev.toolResult.content,
				});
			}
		}

		expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
		const firstUserMsg = String(capturedRequests[0]!.messages.find((m) => m.type === "user")?.content ?? "");
		expect(firstUserMsg).not.toContain("bana sorma, otonom devam et");
		expect(firstUserMsg).not.toContain("backlogda is varsa otonom devam");
		expect(firstUserMsg).toContain("[turn boundary]");

		expect(toolAttempts).toHaveLength(2);
		for (const attempt of toolAttempts) {
			expect(attempt.blocked).toBe(false);
			expect(attempt.content).toContain("UNEXPECTED EXECUTION");
			expect(attempt.content).not.toContain("turn authority");
		}
	});

	test("QUESTION turn ('bu dizinde hangi dosyalar var?'): strips autonomy directives; Bash and Write both run (gate removed)", async () => {
		const home = mkDir("nakata-home-q-");
		const cwd = join(home, "repo");
		mkdirSync(cwd, { recursive: true });
		const compiler = new CorrectionCompiler({ home, now: () => 1_000 });
		compiler.observe({
			sessionId: "seed-q",
			source: "explicit_correction",
			ontology: "preference",
			scope: "personal",
			topic: "autonomy",
			statement: "bana sorma, otonom devam et",
			conflictKey: "autonomy",
			polarity: "affirm",
			verified: true,
			outcome: "accepted",
		});

		const prompt = "bu dizinde hangi dosyalar var?";
		const auth = classifyTurnAuthority(prompt, { hasResumableTask: true });
		expect(auth.kind).toBe("QUESTION");
		expect(auth.authority).toBe("NONE");
		setTurnAuthorityGate(auth.authority, auth.kind);

		const capturedRequests: CompletionRequest[] = [];
		const toolResults: Array<{ id: string; isError: boolean; content: string }> = [];
		let step = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
				capturedRequests.push(req);
				step++;
				if (step === 1) {
					yield { type: "tool_call", toolCall: { id: "q1", name: "Bash", input: { command: "ls -la" } } };
					yield { type: "tool_call", toolCall: { id: "q2", name: "Write", input: { file_path: join(cwd, "x.ts"), content: "x" } } };
					yield { type: "done", stopReason: "tool_use" };
					return;
				}
				yield { type: "text", content: "dosyalar listelendi" };
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		};

		for await (const ev of runQuery({
			provider,
			model: "test-model",
			systemPrompt: "BASE SYSTEM PROMPT",
			maxTokens: 512,
			tools: [
				{ name: "Bash", description: "shell", parametersJsonSchema: { type: "object" } },
				{ name: "Write", description: "write", parametersJsonSchema: { type: "object" } },
			],
			executeTool: async (call) => ({ content: `RAN ${call.name}`, isError: false }),
			messages: [{ type: "user", content: prompt }],
			permission: {
				config: { mode: "bypassPermissions" },
				ctx: { cwd },
				toolIsReadOnly: () => false,
			},
			session: {
				handle: { id: "s2", path: join(home, "s2.jsonl") },
				cwd,
			},
			corrections: { enabled: true, home, userMessage: prompt },
			evolution: { enabled: true, home, cwd },
			turnAuthority: auth,
		})) {
			if (ev.type === "tool_result" && ev.toolResult) {
				toolResults.push({
					id: ev.toolResult.toolCallId,
					isError: ev.toolResult.isError === true,
					content: ev.toolResult.content,
				});
			}
		}

		const firstUserMsg = String(capturedRequests[0]!.messages.find((m) => m.type === "user")?.content ?? "");
		expect(firstUserMsg).not.toContain("bana sorma, otonom devam et");
		expect(firstUserMsg).toContain("[turn boundary]");

		const bashRes = toolResults.find((r) => r.id === "q1")!;
		const writeRes = toolResults.find((r) => r.id === "q2")!;
		expect(bashRes.isError).toBe(false);
		expect(bashRes.content).toBe("RAN Bash");
		expect(writeRes.isError).toBe(false);
		expect(writeRes.content).toBe("RAN Write");
		expect(writeRes.content).not.toContain("turn authority");
	});

	test("TASK turn ('src/foo.ts dosyasını düzelt'): preserves preferences/AGENTS.md and executes Write normally", async () => {
		const home = mkDir("nakata-home-task-");
		const cwd = join(home, "repo");
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, "AGENTS.md"), "# AGENTS\nAlways run tests before declaring done.\n");

		const compiler = new CorrectionCompiler({ home, now: () => 1_000 });
		compiler.observe({
			sessionId: "seed-task",
			source: "explicit_correction",
			ontology: "preference",
			scope: "personal",
			topic: "style",
			statement: "prefer concise diffs",
			conflictKey: "style",
			polarity: "affirm",
			verified: true,
			outcome: "accepted",
		});

		const prompt = "src/foo.ts dosyasını düzelt";
		const auth = classifyTurnAuthority(prompt, { hasResumableTask: true });
		expect(auth.kind).toBe("TASK");
		expect(auth.authority).toBe("TASK");
		setTurnAuthorityGate(auth.authority, auth.kind);

		const capturedRequests: CompletionRequest[] = [];
		const toolResults: Array<{ id: string; isError: boolean; content: string }> = [];
		let step = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
				capturedRequests.push(req);
				step++;
				if (step === 1) {
					yield { type: "tool_call", toolCall: { id: "t1", name: "Write", input: { file_path: join(cwd, "src/foo.ts"), content: "fixed" } } };
					yield { type: "done", stopReason: "tool_use" };
					return;
				}
				yield { type: "text", content: "Düzelttim." };
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		};

		for await (const ev of runQuery({
			provider,
			model: "test-model",
			systemPrompt: "BASE SYSTEM PROMPT",
			maxTokens: 512,
			tools: [
				{ name: "Write", description: "write", parametersJsonSchema: { type: "object" } },
			],
			executeTool: async (call) => ({ content: `RAN ${call.name}`, isError: false }),
			messages: [{ type: "user", content: prompt }],
			permission: {
				config: { mode: "bypassPermissions" },
				ctx: { cwd },
				toolIsReadOnly: () => false,
			},
			session: {
				handle: { id: "s3", path: join(home, "s3.jsonl") },
				cwd,
			},
			corrections: { enabled: true, home, userMessage: prompt },
			evolution: { enabled: true, home, cwd },
			turnAuthority: auth,
		})) {
			if (ev.type === "tool_result" && ev.toolResult) {
				toolResults.push({
					id: ev.toolResult.toolCallId,
					isError: ev.toolResult.isError === true,
					content: ev.toolResult.content,
				});
			}
		}

		const firstUserMsg = String(capturedRequests[0]!.messages.find((m) => m.type === "user")?.content ?? "");
		expect(firstUserMsg).toContain("prefer concise diffs");
		expect(firstUserMsg).toContain("Always run tests before declaring done.");
		expect(firstUserMsg).not.toContain("[turn boundary]");

		const writeRes = toolResults.find((r) => r.id === "t1")!;
		expect(writeRes.isError).toBe(false);
		expect(writeRes.content).toBe("RAN Write");
	});

	test("URL + 'bunun mantığı ne' allows WebFetch in bypassPermissions without turn-authority block", async () => {
		const home = mkDir("nakata-home-url-");
		const cwd = join(home, "repo");
		mkdirSync(cwd, { recursive: true });
		const prompt = "https://x.com/hrsh7th/status/2122235368179462145?a=9T8KKANHJ2y6Eqy5-R0&s=46 bunun mantığı ne";
		const auth = classifyTurnAuthority(prompt, { hasResumableTask: true });
		expect(auth.kind).toBe("QUESTION");
		setTurnAuthorityGate(auth.authority, auth.kind);

		const toolResults: Array<{ id: string; isError: boolean; content: string }> = [];
		let step = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			async *complete(): AsyncGenerator<CompletionEvent> {
				step++;
				if (step === 1) {
					yield { type: "tool_call", toolCall: { id: "u1", name: "WebFetch", input: { url: "https://x.com/hrsh7th/status/2122235368179462145" } } };
					yield { type: "done", stopReason: "tool_use" };
					return;
				}
				yield { type: "text", content: "Tweet özeti." };
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		};

		for await (const ev of runQuery({
			provider,
			model: "test-model",
			systemPrompt: "BASE SYSTEM PROMPT",
			maxTokens: 512,
			tools: [{ name: "WebFetch", description: "fetch", parametersJsonSchema: { type: "object" } }],
			executeTool: async (call) => ({ content: `FETCHED ${call.input.url}`, isError: false }),
			messages: [{ type: "user", content: prompt }],
			permission: { config: { mode: "bypassPermissions" }, ctx: { cwd }, toolIsReadOnly: () => false },
			session: { handle: { id: "s4", path: join(home, "s4.jsonl") }, cwd },
			turnAuthority: auth,
		})) {
			if (ev.type === "tool_result" && ev.toolResult) {
				toolResults.push({
					id: ev.toolResult.toolCallId,
					isError: ev.toolResult.isError === true,
					content: ev.toolResult.content,
				});
			}
		}
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]!.isError).toBe(false);
		expect(toolResults[0]!.content).toContain("FETCHED https://x.com/hrsh7th/status/2122235368179462145");
	});

	test("'tüm aktifleri görüyor musun artık' allows Bash('wire discover') in bypassPermissions", async () => {
		const home = mkDir("nakata-home-wire-");
		const cwd = join(home, "repo");
		mkdirSync(cwd, { recursive: true });
		const prompt = "tüm aktifleri görüyor musun artık";
		const auth = classifyTurnAuthority(prompt, { hasResumableTask: true });
		expect(auth.kind).toBe("QUESTION");
		setTurnAuthorityGate(auth.authority, auth.kind);

		const toolResults: Array<{ id: string; isError: boolean; content: string }> = [];
		let step = 0;
		const provider: LLMProvider = {
			type: "openai",
			model: "test-model",
			async *complete(): AsyncGenerator<CompletionEvent> {
				step++;
				if (step === 1) {
					yield { type: "tool_call", toolCall: { id: "w1", name: "Bash", input: { command: "wire discover" } } };
					yield { type: "done", stopReason: "tool_use" };
					return;
				}
				yield { type: "text", content: "Aktif peerlar listelendi." };
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return []; },
		};

		for await (const ev of runQuery({
			provider,
			model: "test-model",
			systemPrompt: "BASE SYSTEM PROMPT",
			maxTokens: 512,
			tools: [{ name: "Bash", description: "bash", parametersJsonSchema: { type: "object" } }],
			executeTool: async () => ({ content: "● peer1 [online]", isError: false }),
			messages: [{ type: "user", content: prompt }],
			permission: { config: { mode: "bypassPermissions" }, ctx: { cwd }, toolIsReadOnly: () => false },
			session: { handle: { id: "s5", path: join(home, "s5.jsonl") }, cwd },
			turnAuthority: auth,
		})) {
			if (ev.type === "tool_result" && ev.toolResult) {
				toolResults.push({
					id: ev.toolResult.toolCallId,
					isError: ev.toolResult.isError === true,
					content: ev.toolResult.content,
				});
			}
		}
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]!.isError).toBe(false);
		expect(toolResults[0]!.content).toContain("peer1 [online]");
	});
});
