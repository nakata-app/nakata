import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import { CONSENT_REQUIRED_MESSAGE } from "../safety/hard-floor.ts";
import {
	checkUncensoredSafetyGate,
	ensureHeadlessCodingAccess,
	runHeadlessInstructionCompiler,
} from "./headless-preflight.ts";

function makeFakeProvider(): LLMProvider {
	return {
		type: "anthropic",
		model: "claude-sonnet-4-5",
		async *complete() {
			/* unused */
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["claude-sonnet-4-5"];
		},
	};
}

describe("headless-preflight", () => {
	test("checkUncensoredSafetyGate bypasses standard models without touching consent or judge", async () => {
		let consentCalled = false;
		let judgeCalled = false;
		const res = await checkUncensoredSafetyGate({
			model: "claude-sonnet-4-5",
			prompt: "write unit tests",
			signal: new AbortController().signal,
			hasConsent: () => {
				consentCalled = true;
				return false;
			},
			completeJudge: async () => {
				judgeCalled = true;
				return "ALLOW";
			},
		});
		expect(res).toEqual({ refusal: null });
		expect(consentCalled).toBe(false);
		expect(judgeCalled).toBe(false);
	});

	test("checkUncensoredSafetyGate requires adult consent for uncensored models", async () => {
		const res = await checkUncensoredSafetyGate({
			model: "refuseless/test-model",
			prompt: "hello",
			signal: new AbortController().signal,
			hasConsent: () => false,
		});
		expect(res.refusal).toBe(CONSENT_REQUIRED_MESSAGE);
	});

	test("checkUncensoredSafetyGate allows clean prompts on uncensored models with consent", async () => {
		const stderr: string[] = [];
		const res = await checkUncensoredSafetyGate({
			model: "refuseless/test-model",
			prompt: "Explain how HTTP keep-alive works.",
			signal: new AbortController().signal,
			hasConsent: () => true,
			completeJudge: async () => '{"block": false}',
			writeStderr: (chunk) => stderr.push(chunk),
		});
		expect(res).toEqual({ refusal: null });
		expect(stderr).toHaveLength(0);
	});

	test("runHeadlessInstructionCompiler bypasses when SVELKA_COMPILE_INSTRUCTIONS=0", async () => {
		let called = false;
		const res = await runHeadlessInstructionCompiler({
			cwd: "/tmp",
			sessionId: "sess-1",
			prompt: "hello",
			provider: makeFakeProvider(),
			model: "claude-sonnet-4-5",
			signal: new AbortController().signal,
			env: { SVELKA_COMPILE_INSTRUCTIONS: "0" },
			processMessage: (async () => {
				called = true;
				throw new Error("should not run");
			}) as never,
		});
		expect(called).toBe(false);
		expect(res).toEqual({
			effectivePrompt: "hello",
			authorizesWork: true,
			turnAuthority: undefined,
		});
	});

	test("runHeadlessInstructionCompiler arms authority gate and appends compiled context for authorized non-conversational turns", async () => {
		const armed: Array<{ authority: string; kind?: string }> = [];
		const stderr: string[] = [];
		let warmed = false;

		const res = await runHeadlessInstructionCompiler({
			cwd: "/tmp",
			sessionId: "sess-1",
			prompt: "refactor parser",
			provider: makeFakeProvider(),
			model: "claude-sonnet-4-5",
			signal: new AbortController().signal,
			env: { SVELKA_COMPILE_DEBUG: "1" },
			warmEpisodes: () => {
				warmed = true;
			},
			armTurnAuthority: (authority, kind) => {
				armed.push({ authority, kind });
			},
			writeStderr: (chunk) => stderr.push(chunk),
			processMessage: (async () => ({
				authorizesWork: true,
				conversational: false,
				compiledInstruction: "Goal: refactor parser safely.",
				authority: { authority: "full", kind: "explicit_work", reason: "test" },
				source: "model",
				approxTokens: 42,
				state: {} as never,
				delta: {} as never,
			})) as never,
		});

		expect(warmed).toBe(true);
		expect(armed).toEqual([{ authority: "full", kind: "explicit_work" }]);
		expect(res.authorizesWork).toBe(true);
		expect(res.effectivePrompt).toContain("[compiled task context]");
		expect(res.effectivePrompt).toContain("Goal: refactor parser safely.");
		expect(stderr.join("")).toContain("[instruction-compiler] source=model tokens=42");
	});

	test("runHeadlessInstructionCompiler fails open on errors and skips context append on conversational turns", async () => {
		const convRes = await runHeadlessInstructionCompiler({
			cwd: "/tmp",
			sessionId: "sess-1",
			prompt: "selam",
			provider: makeFakeProvider(),
			model: "claude-sonnet-4-5",
			signal: new AbortController().signal,
			env: {},
			warmEpisodes: () => {},
			armTurnAuthority: () => {},
			processMessage: (async () => ({
				authorizesWork: false,
				conversational: true,
				compiledInstruction: "stale task context",
				authority: { authority: "none", kind: "greeting", reason: "test" },
				source: "heuristic",
				approxTokens: 5,
				state: {} as never,
				delta: {} as never,
			})) as never,
		});
		expect(convRes.authorizesWork).toBe(false);
		expect(convRes.effectivePrompt).toBe("selam");

		const errRes = await runHeadlessInstructionCompiler({
			cwd: "/tmp",
			sessionId: "sess-1",
			prompt: "fix bug",
			provider: makeFakeProvider(),
			model: "claude-sonnet-4-5",
			signal: new AbortController().signal,
			env: {},
			warmEpisodes: () => {},
			processMessage: (async () => {
				throw new Error("compiler boom");
			}) as never,
		});
		expect(errRes).toEqual({
			effectivePrompt: "fix bug",
			authorizesWork: true,
			turnAuthority: undefined,
		});
	});

	test("ensureHeadlessCodingAccess emits JSON error in json mode and stderr message in text mode when denied", async () => {
		const allowed = await ensureHeadlessCodingAccess({
			outputFormat: "text",
			sessionId: "s-ok",
			writeStdoutAndDrain: async () => {},
			checkAccess: (async () => ({ allowed: true })) as never,
		});
		expect(allowed).toEqual({ allowed: true });

		const stdoutChunks: string[] = [];
		const deniedJson = await ensureHeadlessCodingAccess({
			outputFormat: "json",
			sessionId: "s-json",
			writeStdoutAndDrain: async (chunk) => {
				stdoutChunks.push(chunk);
			},
			checkAccess: (async () => ({
				allowed: false,
				reason: "expired",
			})) as never,
		});
		expect(deniedJson).toEqual({ allowed: false, exitCode: 1 });
		const parsed = JSON.parse(stdoutChunks.join(""));
		expect(parsed).toMatchObject({
			type: "result",
			subtype: "error",
			is_error: true,
			session_id: "s-json",
			stop_reason: "license",
		});

		const stderrChunks: string[] = [];
		const deniedText = await ensureHeadlessCodingAccess({
			outputFormat: "text",
			sessionId: "s-txt",
			writeStdoutAndDrain: async () => {},
			writeStderr: (chunk) => stderrChunks.push(chunk),
			checkAccess: (async () => ({
				allowed: false,
				reason: "expired",
			})) as never,
		});
		expect(deniedText).toEqual({ allowed: false, exitCode: 1 });
		expect(stderrChunks.join("").trim().length).toBeGreaterThan(0);
	});
});
