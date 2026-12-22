import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";
import {
	emitHeadlessFinalOutput,
	runHeadlessPostRunVerification,
} from "./headless-post-run.ts";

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

const MUTATING_CONVERSATION: ConversationMessage[] = [
	{ type: "user", content: "edit foo.ts" },
	{
		type: "assistant",
		content: "editing",
		toolCalls: [{ id: "tc-1", name: "Edit", input: { file_path: "foo.ts" } }],
	},
	{ type: "tool_result", toolCallId: "tc-1", toolName: "Edit", content: "ok", isError: false },
];

describe("headless-post-run", () => {
	test("runHeadlessPostRunVerification skips when disabled or exitCode is non-zero", async () => {
		let verifyCalled = false;
		const disabled = await runHeadlessPostRunVerification({
			sessionId: "s1",
			cwd: "/tmp",
			exitCode: 0,
			model: "claude-sonnet-4-5",
			provider: makeFakeProvider(),
			env: {},
			readConversation: () => MUTATING_CONVERSATION,
			verify: (async () => {
				verifyCalled = true;
				return null;
			}) as never,
		});
		expect(disabled).toEqual({ exitCode: 0, finalVerification: null });
		expect(verifyCalled).toBe(false);

		const failedRun = await runHeadlessPostRunVerification({
			sessionId: "s1",
			cwd: "/tmp",
			exitCode: 1,
			model: "claude-sonnet-4-5",
			provider: makeFakeProvider(),
			env: { SVELKA_VERIFICATION_AGENT: "1" },
			readConversation: () => MUTATING_CONVERSATION,
			verify: (async () => {
				verifyCalled = true;
				return null;
			}) as never,
		});
		expect(failedRun).toEqual({ exitCode: 1, finalVerification: null });
		expect(verifyCalled).toBe(false);
	});

	test("runHeadlessPostRunVerification runs auditor on mutating turns and handles failure/throw exit codes", async () => {
		const stderrPass: string[] = [];
		const passRes = await runHeadlessPostRunVerification({
			sessionId: "s2",
			cwd: "/tmp",
			exitCode: 0,
			model: "claude-sonnet-4-5",
			provider: makeFakeProvider(),
			env: { SVELKA_VERIFICATION_AGENT: "1" },
			readConversation: () => MUTATING_CONVERSATION,
			verify: (async () => ({
				verdict: "PASS",
				evidence: "All checks green.",
			})) as never,
			writeStderr: (chunk) => stderrPass.push(chunk),
		});
		expect(passRes.exitCode).toBe(0);
		expect(passRes.finalVerification).toEqual({
			verdict: "PASS",
			evidence: "All checks green.",
		});
		expect(stderrPass.join("")).toContain("PASS");

		const stderrErr: string[] = [];
		const errRes = await runHeadlessPostRunVerification({
			sessionId: "s3",
			cwd: "/tmp",
			exitCode: 0,
			model: "claude-sonnet-4-5",
			provider: makeFakeProvider(),
			env: { SVELKA_VERIFICATION_AGENT: "1" },
			readConversation: () => MUTATING_CONVERSATION,
			verify: (async () => {
				throw new Error("auditor crashed");
			}) as never,
			writeStderr: (chunk) => stderrErr.push(chunk),
		});
		expect(errRes.exitCode).toBe(3);
		expect(errRes.finalVerification).toEqual({
			verdict: "PARTIAL",
			evidence: "auditor crashed",
		});
		expect(stderrErr.join("")).toContain("[verification/error] auditor crashed");
	});

	test("emitHeadlessFinalOutput emits json, stream-json, and silent text output accurately", () => {
		const jsonOut: string[] = [];
		emitHeadlessFinalOutput({
			outputFormat: "json",
			sessionId: "sess-json",
			model: "claude-sonnet-4-5",
			exitCode: 0,
			streamResult: {
				exitCode: 0,
				stopReason: "end_turn",
				jsonResult: { subtype: "success", isError: false, result: "done!" },
				usage: { input: 10, output: 5 },
			},
			finalVerification: { verdict: "FAIL", evidence: "missing test" },
			runMaxTurns: 10,
			maxMsOverride: undefined,
			interrupted: false,
			writeStdout: (chunk) => jsonOut.push(chunk),
		});
		const parsedJson = JSON.parse(jsonOut.join(""));
		expect(parsedJson).toMatchObject({
			type: "result",
			subtype: "error",
			is_error: true,
			session_id: "sess-json",
			model: "claude-sonnet-4-5",
			stop_reason: "end_turn",
		});
		expect("earlier_results" in parsedJson).toBe(false);

		const multiJsonOut: string[] = [];
		emitHeadlessFinalOutput({
			outputFormat: "json",
			sessionId: "sess-json-multi",
			model: "claude-sonnet-4-5",
			exitCode: 0,
			streamResult: {
				exitCode: 0,
				stopReason: "end_turn",
				jsonResult: { subtype: "success", isError: false, result: "turn 1\n\nturn 2" },
				earlierResults: ["turn 1"],
				usage: { input: 12, output: 8 },
			},
			finalVerification: null,
			runMaxTurns: 10,
			maxMsOverride: undefined,
			interrupted: false,
			writeStdout: (chunk) => multiJsonOut.push(chunk),
		});
		const parsedMultiJson = JSON.parse(multiJsonOut.join(""));
		expect(parsedMultiJson.earlier_results).toEqual(["turn 1"]);

		const streamOut: string[] = [];
		emitHeadlessFinalOutput({
			outputFormat: "stream-json",
			sessionId: "sess-stream",
			model: "claude-sonnet-4-5",
			exitCode: 0,
			streamResult: { exitCode: 0, stopReason: "end_turn", contextTokens: 1234 },
			finalVerification: null,
			runMaxTurns: 10,
			maxMsOverride: undefined,
			interrupted: false,
			writeStdout: (chunk) => streamOut.push(chunk),
		});
		const parsedStream = JSON.parse(streamOut.join(""));
		expect(parsedStream).toMatchObject({
			type: "result",
			session_id: "sess-stream",
			is_error: false,
		});

		const textOut: string[] = [];
		const textState = emitHeadlessFinalOutput({
			outputFormat: "text",
			sessionId: "sess-text",
			model: "claude-sonnet-4-5",
			exitCode: 0,
			streamResult: { exitCode: 0, stopReason: "end_turn" },
			finalVerification: null,
			runMaxTurns: 10,
			maxMsOverride: undefined,
			interrupted: false,
			writeStdout: (chunk) => textOut.push(chunk),
		});
		expect(textOut).toHaveLength(0);
		expect(textState.terminalState).toBeTruthy();
	});
});
