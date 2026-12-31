import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCustomProvidersCacheForTest } from "../provider/custom-providers.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage, ToolDefinition } from "../types/core.ts";
import { rememberContextWindow } from "./context-window.ts";
import type { RunAgentOptions } from "./engine.ts";
import {
	POST_TOOL_RECOVERY_PROMPT,
	prepareProviderWorkingSet,
	resolveEngineRunLimits,
} from "./engine-working-set.ts";
import { LocalToolOperationManager } from "./operation-runtime.ts";
import { createTurnGuardState } from "./turn-guard.ts";

function makeBaseOpts(overrides: Partial<RunAgentOptions> = {}): RunAgentOptions {
	const tools: ToolDefinition[] = [
		{ name: "Read", description: "Read file", parametersJsonSchema: { type: "object" } },
	];
	return {
		provider: {
			type: "openai",
			model: "gpt-5",
			complete: async function* () {},
			completeSync: async () => "",
			healthCheck: async () => true,
			listModels: async () => ["gpt-5"],
		} as LLMProvider,
		systemPrompt: "sys",
		model: "gpt-5",
		maxTokens: 1024,
		tools,
		executeTool: async () => ({ content: "" }),
		messages: [{ type: "user", content: "hello" }],
		...overrides,
	};
}

describe("engine-working-set", () => {
	test("resolveEngineRunLimits honors explicit options and derives bounded adaptive cap", () => {
		const limits = resolveEngineRunLimits(makeBaseOpts({ maxTurns: 10, adaptiveTurns: true }));
		expect(limits.initialMaxTurns).toBe(10);
		expect(limits.isAdaptiveTurnsEnabled).toBe(true);
		expect(limits.adaptiveTurnsCap).toBe(15);
		expect(limits.maxRunInputTokens).toBe(Infinity);
	});

	test("prepareProviderWorkingSet enforces prefixStableTools and injects recovery + plan prompts cleanly", async () => {
		const guard = createTurnGuardState(1024);
		const opMgr = new LocalToolOperationManager();
		const baseMsgs: ConversationMessage[] = [{ type: "user", content: "work" }];

		const nonStable = await prepareProviderWorkingSet({
			opts: makeBaseOpts({ prefixStableTools: false, currentPlan: () => "Plan: step 1" }),
			messages: baseMsgs,
			guard,
			operationManager: opMgr,
			deferredSteering: undefined,
			deferredSystems: undefined,
			lastInput: 0,
			inputBudgetFinalizing: true,
			wallClockFinalizing: false,
			reconcileOnlyNextAttempt: true,
			contextOverflowScale: 1,
			workingSetSummaryPending: false,
			workingSetSummaryDisabled: false,
		});
		expect(nonStable.suppressTools).toBe(true);
		expect(nonStable.toolsForTurn).toEqual([]);
		expect(nonStable.providerMessages.at(-2)?.content).toBe("Plan: step 1");
		expect(nonStable.providerMessages.at(-1)?.content).toBe(POST_TOOL_RECOVERY_PROMPT);

		const stable = await prepareProviderWorkingSet({
			opts: makeBaseOpts({ prefixStableTools: true, currentPlan: () => "Plan: step 1" }),
			messages: baseMsgs,
			guard,
			operationManager: opMgr,
			deferredSteering: undefined,
			deferredSystems: undefined,
			lastInput: 0,
			inputBudgetFinalizing: false,
			wallClockFinalizing: true,
			reconcileOnlyNextAttempt: false,
			contextOverflowScale: 1,
			workingSetSummaryPending: false,
			workingSetSummaryDisabled: false,
		});
		expect(stable.suppressTools).toBe(true);
		expect(stable.toolsForTurn.length).toBe(1);
		expect(stable.toolChoiceForTurn).toBe("none");
		expect(stable.providerMessages.some((m) => m.content === "Plan: step 1")).toBe(false);
	});

	test("prepareProviderWorkingSet materializes speculative asyncPending placeholder results without mutating canonical history", async () => {
		const guard = createTurnGuardState(1024);
		const opMgr = new LocalToolOperationManager();
		const started = opMgr.submit(
			{ id: "t1", name: "Read", input: { path: "a.ts" } },
			() => new Promise(() => {}),
		);
		guard.asyncPending = {
			calls: [{ id: "t1", name: "Read", input: { path: "a.ts" } }],
			operations: [{ index: 0, operationId: started.id }],
			startedAt: Date.now(),
		};
		const canonical: ConversationMessage[] = [
			{ type: "user", content: "read a.ts" },
			{ type: "assistant", content: "", toolCalls: [{ id: "t1", name: "Read", input: { path: "a.ts" } }] },
		];

		const prepared = await prepareProviderWorkingSet({
			opts: makeBaseOpts(),
			messages: canonical,
			guard,
			operationManager: opMgr,
			deferredSteering: [{ type: "user", content: "steered note" }],
			deferredSystems: undefined,
			lastInput: 0,
			inputBudgetFinalizing: false,
			wallClockFinalizing: false,
			reconcileOnlyNextAttempt: false,
			contextOverflowScale: 1,
			workingSetSummaryPending: false,
			workingSetSummaryDisabled: false,
		});

		expect(canonical.length).toBe(2);
		expect(prepared.providerMessages.length).toBe(4);
		expect(prepared.providerMessages[2]?.type).toBe("tool_result");
		expect(prepared.providerMessages[3]).toEqual({ type: "user", content: "steered note" });
	});

	test("prepareProviderWorkingSet honors custom-provider contextWindow above 150k and clamps to smaller learnedContextWindow", async () => {
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevKey = process.env.TEST_WS_OR_KEY;
		const tempHome = mkdtempSync(join(tmpdir(), "nakata-ws-custom-"));
		const wideModel = "ws-custom-wide/deepseek-v4.1";
		const clampedModel = "ws-custom-clamped/deepseek-v4.1";
		try {
			writeFileSync(
				join(tempHome, "custom-providers.json"),
				JSON.stringify({
					providers: {
						"ws-custom-wide": {
							baseUrl: "https://openrouter.ai/api/v1",
							apiKeyEnv: "TEST_WS_OR_KEY",
							stripPrefix: true,
							contextWindow: 360_000,
							models: ["deepseek-v4.1"],
						},
						"ws-custom-clamped": {
							baseUrl: "https://openrouter.ai/api/v1",
							apiKeyEnv: "TEST_WS_OR_KEY",
							stripPrefix: true,
							contextWindow: 360_000,
							models: ["deepseek-v4.1"],
						},
					},
				}),
			);
			process.env.NAKATA_RUNTIME_HOME = tempHome;
			process.env.SVELKA_RUNTIME_HOME = tempHome;
			process.env.TEST_WS_OR_KEY = "sk-test-ws";
			resetCustomProvidersCacheForTest();

			const largeMessages: ConversationMessage[] = [{ type: "user", content: "start" }];
			for (let i = 0; i < 8; i++) {
				largeMessages.push({
					type: "assistant",
					content: `turn ${i}`,
					toolCalls: [{ id: `ws-${i}`, name: "Read", input: { path: `f${i}.ts` } }],
				});
				largeMessages.push({
					type: "tool_result",
					toolCallId: `ws-${i}`,
					toolName: "Read",
					content: `data-${i}-${"x".repeat(50_000)}`,
				});
			}

			const runFor = async (model: string) =>
				prepareProviderWorkingSet({
					opts: makeBaseOpts({ model, maxTokens: 16_384, messages: largeMessages }),
					messages: largeMessages.slice(),
					guard: createTurnGuardState(16_384),
					operationManager: new LocalToolOperationManager(),
					deferredSteering: undefined,
					deferredSystems: undefined,
					lastInput: 100_000,
					inputBudgetFinalizing: false,
					wallClockFinalizing: false,
					reconcileOnlyNextAttempt: false,
					contextOverflowScale: 1,
					workingSetSummaryPending: false,
					workingSetSummaryDisabled: false,
				});

			const wide = await runFor(wideModel);
			expect(wide.messages.length).toBe(largeMessages.length);
			expect(wide.messages[0]?.content).toBe("start");

			rememberContextWindow(clampedModel, 64_000);
			const clamped = await runFor(clampedModel);
			expect(clamped.messages[0]?.content).toContain("[Context budget:");
		} finally {
			resetCustomProvidersCacheForTest();
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevKey === undefined) delete process.env.TEST_WS_OR_KEY;
			else process.env.TEST_WS_OR_KEY = prevKey;
			rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("prepareProviderWorkingSet skips premature fitContextBudget when calibrated real usage fits window", async () => {
		const { messageListChars } = await import("./engine-working-set.ts");
		// 120K chars on default 150K window (~48K char-est, plus let's push past 150K char-est at 2.5 chars/tok = 400K chars)
		const denseButShortReal: ConversationMessage[] = [{ type: "user", content: "start" }];
		for (let i = 0; i < 10; i++) {
			denseButShortReal.push({
				type: "assistant",
				content: `step ${i}`,
				toolCalls: [{ id: `cal-${i}`, name: "Read", input: { path: `f${i}.ts` } }],
			});
			denseButShortReal.push({
				type: "tool_result",
				toolCallId: `cal-${i}`,
				toolName: "Read",
				content: `row-${i}-` + "abcdefg ".repeat(5_000), // ~40K chars each => ~400K chars (~160K est @ 2.5 > 150K!)
			});
		}
		const measuredChars = messageListChars(denseButShortReal.slice(0, -1));
		const prepared = await prepareProviderWorkingSet({
			opts: makeBaseOpts({ model: "gpt-5", maxTokens: 4096, messages: denseButShortReal }),
			messages: denseButShortReal.slice(),
			guard: createTurnGuardState(4096),
			operationManager: new LocalToolOperationManager(),
			deferredSteering: undefined,
			deferredSystems: undefined,
			// Real tokens reported as 95K (< 150K - 4096 - 1024 = 144,880), even though 400K/2.5 = 160K!
			lastInput: 95_000,
			lastMeasuredChars: measuredChars,
			inputBudgetFinalizing: false,
			wallClockFinalizing: false,
			reconcileOnlyNextAttempt: false,
			contextOverflowScale: 1,
			workingSetSummaryPending: false,
			workingSetSummaryDisabled: false,
		});
		expect(prepared.messages.length).toBe(denseButShortReal.length);
		expect(prepared.messages[0]?.content).toBe("start");
	});

	test("prepareProviderWorkingSet triggers summarizeWorkingSet at custom-provider compactThreshold on 1M window", async () => {
		const prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
		const prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
		const prevKey = process.env.TEST_WS_THRESH_KEY;
		const tempHome = mkdtempSync(join(tmpdir(), "nakata-ws-thresh-"));
		const model = "ws-thresh/deepseek-v4.1";
		try {
			writeFileSync(
				join(tempHome, "custom-providers.json"),
				JSON.stringify({
					providers: {
						"ws-thresh": {
							baseUrl: "https://openrouter.ai/api/v1",
							apiKeyEnv: "TEST_WS_THRESH_KEY",
							stripPrefix: true,
							contextWindow: 1_048_576,
							compactThreshold: 280_000,
							models: ["deepseek-v4.1"],
						},
					},
				}),
			);
			process.env.NAKATA_RUNTIME_HOME = tempHome;
			process.env.SVELKA_RUNTIME_HOME = tempHome;
			process.env.TEST_WS_THRESH_KEY = "sk-test-thresh";
			resetCustomProvidersCacheForTest();

			let summarizeCalls = 0;
			const summarizeWorkingSet = async (msgs: ConversationMessage[]) => {
				summarizeCalls++;
				return [{ type: "system" as const, content: "[Earlier conversation summary]\nCompacted." }, ...msgs.slice(-1)];
			};
			const baseMsgs: ConversationMessage[] = [
				{ type: "user", content: "goal" },
				{ type: "assistant", content: "step 1" },
				{ type: "user", content: "continue" },
			];

			const under = await prepareProviderWorkingSet({
				opts: makeBaseOpts({ model, maxTokens: 8192, messages: baseMsgs, summarizeWorkingSet }),
				messages: baseMsgs.slice(),
				guard: createTurnGuardState(8192),
				operationManager: new LocalToolOperationManager(),
				deferredSteering: undefined,
				deferredSystems: undefined,
				lastInput: 250_000,
				inputBudgetFinalizing: false,
				wallClockFinalizing: false,
				reconcileOnlyNextAttempt: false,
				contextOverflowScale: 1,
				workingSetSummaryPending: false,
				workingSetSummaryDisabled: false,
			});
			expect(summarizeCalls).toBe(0);
			expect(under.messages.length).toBe(3);

			const over = await prepareProviderWorkingSet({
				opts: makeBaseOpts({ model, maxTokens: 8192, messages: baseMsgs, summarizeWorkingSet }),
				messages: baseMsgs.slice(),
				guard: createTurnGuardState(8192),
				operationManager: new LocalToolOperationManager(),
				deferredSteering: undefined,
				deferredSystems: undefined,
				lastInput: 290_000,
				inputBudgetFinalizing: false,
				wallClockFinalizing: false,
				reconcileOnlyNextAttempt: false,
				contextOverflowScale: 1,
				workingSetSummaryPending: false,
				workingSetSummaryDisabled: false,
			});
			expect(summarizeCalls).toBe(1);
			expect(over.messages[0]?.content).toContain("[Earlier conversation summary]");
		} finally {
			resetCustomProvidersCacheForTest();
			if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
			else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
			if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
			if (prevKey === undefined) delete process.env.TEST_WS_THRESH_KEY;
			else process.env.TEST_WS_THRESH_KEY = prevKey;
			rmSync(tempHome, { recursive: true, force: true });
		}
	});

	test("prepareProviderWorkingSet fits repeated-Read history without dangling dedup references and updates messageListChars on mutation", async () => {
		const { messageListChars } = await import("./engine-working-set.ts");
		const repeatedBody = "line-data-for-dedup\n".repeat(120); // > 1024 chars
		const messages: ConversationMessage[] = [{ type: "user", content: "inspect repeated reads" }];
		for (let i = 0; i < 12; i++) {
			messages.push({
				type: "assistant",
				content: `read step ${i}`,
				toolCalls: [
					{ id: `r-${i}`, name: "Read", input: { file_path: "same.ts", offset: 1, limit: 100 } },
					{ id: `w-${i}`, name: "Write", input: { file_path: `out-${i}.ts`, content: "z".repeat(15_000) } },
				],
			});
			messages.push({ type: "tool_result", toolCallId: `r-${i}`, toolName: "Read", content: repeatedBody });
			messages.push({ type: "tool_result", toolCallId: `w-${i}`, toolName: "Write", content: "ok" });
		}

		// Force budget pressure even after Read deduplication, using a tight maxContextTokens.
		const prepared = await prepareProviderWorkingSet({
			opts: makeBaseOpts({ maxContextTokens: 18_000, maxTokens: 1_024, messages }),
			messages: messages.slice(),
			guard: createTurnGuardState(1_024),
			operationManager: new LocalToolOperationManager(),
			deferredSteering: undefined,
			deferredSystems: undefined,
			lastInput: 0,
			inputBudgetFinalizing: false,
			wallClockFinalizing: false,
			reconcileOnlyNextAttempt: false,
			contextOverflowScale: 1,
			workingSetSummaryPending: false,
			workingSetSummaryDisabled: false,
		});

		// Canonical working set retains full outputs (never dedup placeholders), and
		// providerMessages must never point at an evicted Read anchor ID.
		const survivingReadIds = new Set(
			prepared.messages
				.filter((m): m is Extract<ConversationMessage, { type: "tool_result" }> => m.type === "tool_result" && m.toolName === "Read")
				.map((m) => m.toolCallId),
		);
		for (const m of prepared.messages) {
			if (m.type === "tool_result" && m.toolName === "Read") {
				expect(m.content).not.toContain("earlier Read ");
			}
		}
		for (const m of prepared.providerMessages) {
			if (m.type === "tool_result" && m.toolName === "Read") {
				const ref = /earlier Read (r-\d+)/.exec(m.content);
				if (ref) expect(survivingReadIds.has(ref[1]!)).toBe(true);
			}
		}

		// Verify messageListChars reacts immediately when toolCalls input is replaced.
		const beforeChars = messageListChars(messages);
		const secondAssistant = messages[1] as Extract<ConversationMessage, { type: "assistant" }>;
		secondAssistant.toolCalls![1]!.input = { file_path: "out-0.ts", content: "short" };
		expect(messageListChars(messages)).toBeLessThan(beforeChars - 10_000);
	});
});
