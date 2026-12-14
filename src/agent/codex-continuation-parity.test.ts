import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";
import { runAgent, type EngineEvent, type RunAgentOptions } from "./engine.ts";

function scripted(turns: CompletionEvent[][]) {
	let calls = 0;
	const provider: LLMProvider = {
		type: "openai",
		model: "mock",
		async *complete() {
			const events = turns[calls++] ?? [];
			for (const event of events) yield event;
		},
		completeSync: async () => "",
		healthCheck: async () => true,
		listModels: async () => ["mock"],
	};
	return { provider, calls: () => calls };
}

async function run(provider: LLMProvider, model = "mock", maxTurns = 8, extra: Partial<RunAgentOptions> = {}) {
	const events: EngineEvent[] = [];
	for await (const event of runAgent({
		provider,
		model,
		systemPrompt: "",
		maxTokens: 128,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "Solve the task completely." }],
		maxTurns,
		...extra,
	})) events.push(event);
	return events;
}

const text = (content: string): CompletionEvent => ({ type: "text", content });
const done = (endTurn?: boolean): CompletionEvent => ({
	type: "done",
	stopReason: "end_turn",
	...(endTurn === undefined ? {} : { endTurn }),
});

describe("semantic continuation", () => {
	test("endTurn=false opens another sampling pass in the same task", async () => {
		const s = scripted([[text("That path failed; I have another approach."), done(false)], [text("Solved."), done(true)]]);
		const events = await run(s.provider);
		expect(s.calls()).toBe(2);
		expect(events.find((e) => e.type === "done")?.outcome).toBe("VERIFIED");
	});

	test("endTurn=true remains terminal when no stop hook blocks it", async () => {
		const s = scripted([[text("Solved."), done(true)]]);
		await run(s.provider);
		expect(s.calls()).toBe(1);
	});

	test("unknown endTurn keeps legacy terminal behavior for ordinary final prose", async () => {
		const s = scripted([[text("Here is the answer."), done()]]);
		await run(s.provider);
		expect(s.calls()).toBe(1);
	});

	test("stop-hook continuation is not disabled for strong GPT models", async () => {
		const s = scripted([[text("Next I'll inspect the other implementation."), done()], [text("Found it and finished."), done(true)]]);
		await run(s.provider, "gpt-5.6-sol");
		expect(s.calls()).toBe(2);
	});

	test("repeated semantic follow-up without progress is bounded", async () => {
		const repeat = [text("Still working."), done(false)];
		const s = scripted([repeat, repeat, repeat, repeat]);
		const events = await run(s.provider, "gpt-6-astra", 8);
		expect(s.calls()).toBe(3);
		expect(events.find((e) => e.type === "error")?.error).toContain("provider continuation loop detected");
		expect(events.some((e) => e.type === "done")).toBe(false);
	});

	test("semantic continuation wins over final-sounding prose", async () => {
		const s = scripted([[text("I cannot solve this with the first approach."), done(false)], [text("The alternate path solved it."), done(true)]]);
		await run(s.provider, "gpt-6-astra");
		expect(s.calls()).toBe(2);
	});

	test("semantic continuation closes the sampling item before opening the next one", async () => {
		const s = scripted([[text("Trying another route."), done(false)], [text("Solved."), done(true)]]);
		const events = await run(s.provider);
		const firstBoundary = events.findIndex((event) => event.type === "turn_done");
		const secondStart = events.findIndex((event, index) => index > firstBoundary && event.type === "turn_started");
		expect(firstBoundary).toBeGreaterThan(-1);
		expect(secondStart).toBeGreaterThan(firstBoundary);
	});

	test("a stop hook may still block endTurn=true when prose explicitly promises more work", async () => {
		const s = scripted([[text("Next I'll run the verification."), done(true)], [text("Verification passed; finished."), done(true)]]);
		await run(s.provider, "gpt-5.6-sol");
		expect(s.calls()).toBe(2);
	});

	test("empty endTurn=false follows up but cannot spin forever", async () => {
		const empty = [done(false)];
		const s = scripted([empty, empty, empty, empty]);
		const events = await run(s.provider, "gpt-6-astra", 8);
		expect(s.calls()).toBe(3);
		expect(events.find((event) => event.type === "error")?.error).toContain("empty follow-up");
	});

	test("a blocking Stop hook re-drives sampling with corrective context", async () => {
		const seenMessages: string[] = [];
		let hookCalls = 0;
		const s = scripted([[text("Finished."), done(true)], [text("Verified and finished."), done(true)]]);
		const events = await run(s.provider, "gpt-5.6-sol", 8, {
			stopHook: async ({ stopHookActive }) => {
				hookCalls++;
				seenMessages.push(String(stopHookActive));
				return hookCalls === 1
					? { blocked: true, stop: false, reason: "Run verification before stopping." }
					: { blocked: false, stop: false };
			},
		});
		expect(s.calls()).toBe(2);
		expect(hookCalls).toBe(2);
		expect(seenMessages).toEqual(["false", "true"]);
		expect(events.some((event) => event.type === "done")).toBe(true);
	});

	test("a repeated identical Stop-hook block is bounded", async () => {
		const s = scripted([[text("Finished."), done(true)], [text("Finished again."), done(true)], [text("Still finished."), done(true)], [text("Again."), done(true)]]);
		const events = await run(s.provider, "gpt-6-astra", 8, {
			stopHook: async () => ({ blocked: true, stop: false, reason: "Missing verification." }),
		});
		expect(s.calls()).toBe(3);
		expect(events.find((event) => event.type === "error")?.error).toContain("stop hook repeatedly blocked completion");
	});

	test("matches the Codex core follow-up equation across 192 deterministic states", async () => {
		const failures: string[] = [];
		for (const firstEndTurn of [undefined, true, false] as const) {
			for (const hasTool of [false, true]) {
				for (const pendingInput of [false, true]) {
					for (const stopBlocked of [false, true]) {
						for (const toolError of [false, true]) {
							for (const strongModel of [false, true]) {
								for (const finalEndTurn of [undefined, true] as const) {
									let providerCalls = 0;
									let drainCalls = 0;
									let stopCalls = 0;
									const provider: LLMProvider = {
										type: "openai", model: "mock",
										async *complete() {
											providerCalls++;
											if (providerCalls === 1) {
												if (hasTool) yield { type: "tool_call", toolCall: { id: "t1", name: "Read", input: { path: "x" } } };
												else yield text("Initial result.");
												yield done(firstEndTurn);
												return;
											}
											yield text("Complete.");
											yield done(finalEndTurn);
										},
										completeSync: async () => "", healthCheck: async () => true, listModels: async () => ["mock"],
									};
									await run(provider, strongModel ? "gpt-5.6-sol" : "mock", 6, {
										executeTool: async () => ({ content: "tool result", isError: toolError }),
										drainPendingUserMessages: () => {
											drainCalls++;
											return pendingInput && drainCalls === 2 ? ["queued input"] : [];
										},
										stopHook: async () => {
											stopCalls++;
											return stopBlocked && stopCalls === 1
												? { blocked: true, stop: false, reason: "one corrective pass" }
												: { blocked: false, stop: false };
										},
									});
									const modelNeedsFollowUp = hasTool || firstEndTurn === false;
									const needsFollowUp = modelNeedsFollowUp || pendingInput;
									const expectedCalls = 1 + (needsFollowUp ? 1 : 0) + (stopBlocked ? 1 : 0);
									if (providerCalls !== expectedCalls) failures.push(JSON.stringify({ firstEndTurn, hasTool, pendingInput, stopBlocked, toolError, strongModel, finalEndTurn, providerCalls, expectedCalls }));
								}
							}
						}
					}
				}
			}
		}
		expect(failures).toEqual([]);
	});
});
