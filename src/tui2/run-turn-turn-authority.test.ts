import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTurnAuthorityGate } from "../permission/mode.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import { type RunTurnDeps, runTurn } from "./shared/run-turn.ts";

afterEach(() => {
	clearTurnAuthorityGate();
});

test("real runTurn suppresses dispatchHint and compiled task context when authorizesWork is false", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-turn-auth-"));
	const previousHome = process.env.HOME;
	const previousFlag = process.env.SVELKA_COMPILE_INSTRUCTIONS;
	const capturedRequests: CompletionRequest[] = [];
	const ac = new AbortController();
	const deps = {
		ctx: { cwd: home, signal: ac.signal },
		model: "test",
		maxTokens: 256,
		registry: { toDefinitions: () => [], get: () => undefined, all: () => [] },
		permConfig: {},
		runtime: { signal: ac.signal, settings: {} },
		setMessages: () => {},
		setContextTokens: () => {},
		sessionRef: { current: { id: "isolated-turn-auth", path: join(home, "turn.jsonl") } },
		modelRef: { current: "test" },
		providerRef: {
			current: {
				type: "openai",
				model: "test",
				completeSync: async () => "",
				healthCheck: async () => true,
				listModels: async () => ["test"],
				async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
					capturedRequests.push(req);
					yield { type: "text", content: "Anladım." };
					yield { type: "done", stopReason: "stop" };
				},
			},
		},
		systemPromptRef: { current: "BASE SYSTEM PROMPT" },
		turnAcRef: { current: null as AbortController | null },
		pendingRef: { current: [] },
		contextTokens: 0,
		hooks: { hasAnyHooks: false },
		refreshUsage: () => {},
		voiceOutRef: {},
		onPermission: async () => "allow",
		speakResponse: () => {},
		isCommandAttempt: () => false,
		setQueued: () => {},
		steering: null,
		onNotice: () => {},
		onEngineEvent: () => {},
	} as unknown as RunTurnDeps;

	try {
		process.env.HOME = home;
		delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		await runTurn(deps, "3 tane google accountım var argon modeli var", undefined, "ultracode");

		expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
		const firstUserMsg = String(capturedRequests[0]!.messages.find((m) => m.type === "user")?.content ?? "");
		expect(firstUserMsg).not.toContain("[dispatch hint]");
		expect(firstUserMsg).not.toContain("[compiled task context]");
		expect(firstUserMsg).toContain("[turn boundary]");

		// Even a question whose keywords match classifyDispatch must NOT receive [dispatch hint] or [compiled task context].
		capturedRequests.length = 0;
		await runTurn(deps, "bu codebase end-to-end nasıl çalışıyor?", undefined, "ultracode");
		expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
		const questionUserMsg = String(capturedRequests[0]!.messages.find((m) => m.type === "user")?.content ?? "");
		expect(questionUserMsg).not.toContain("[dispatch hint]");
		expect(questionUserMsg).not.toContain("[compiled task context]");
		expect(questionUserMsg).toContain("[turn boundary]");

		// Control: an explicit multi-file TASK turn still receives [dispatch hint].
		capturedRequests.length = 0;
		await runTurn(deps, "src/a.ts src/b.ts src/c.ts src/d.ts dosyalarını düzelt", undefined, "ultracode");
		expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
		const taskUserMsg = String(capturedRequests[0]!.messages.find((m) => m.type === "user")?.content ?? "");
		expect(taskUserMsg).toContain("[dispatch hint]");
		expect(taskUserMsg).not.toContain("[turn boundary]");
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousFlag === undefined) delete process.env.SVELKA_COMPILE_INSTRUCTIONS;
		else process.env.SVELKA_COMPILE_INSTRUCTIONS = previousFlag;
		rmSync(home, { recursive: true, force: true });
	}
// 15s is too tight when the full battery runs this beside ~950 other files.
}, 60_000);
