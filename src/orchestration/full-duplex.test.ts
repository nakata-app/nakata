import { expect, test } from "bun:test";
import type { FullDuplexAgent, FullDuplexResult, FullDuplexState } from "./full-duplex.ts";
import { createAsyncAgent, runAsyncAgents } from "./full-duplex.ts";

function fakeAgent(id: string, delayMs: number, counters: { active: number; peak: number }): FullDuplexAgent {
  let state: FullDuplexState = { status: "idle", turn: 0, lastEventAt: 0, eventsProcessed: 0 };
  const complete = new Set<(result: FullDuplexResult) => void>();
  const errors = new Set<(error: Error) => void>();
  const events = new Set<() => void>();
  return {
    async start() {
      state = { ...state, status: "running" };
      counters.active++;
      counters.peak = Math.max(counters.peak, counters.active);
      await Bun.sleep(delayMs);
      counters.active--;
      state = { ...state, status: "completed", turn: 1 };
      const result: FullDuplexResult = {
        success: true,
        messages: [{ type: "assistant", content: id }],
        usage: { input: 1, output: 2, cacheHit: 0, cacheMiss: 0 },
        stopReason: "end_turn",
        durationMs: delayMs,
        turnsCompleted: 1,
      };
      for (const handler of complete) handler(result);
    },
    async stop() { state = { ...state, status: "cancelled" }; },
    onEvent(handler) { const wrapped = () => handler({ type: "turn_started" }); events.add(wrapped); return () => events.delete(wrapped); },
    onComplete(handler) { complete.add(handler); return () => complete.delete(handler); },
    onError(handler) { errors.add(handler); return () => errors.delete(handler); },
    getState() { return { ...state }; },
  };
}

test("runAsyncAgents respects concurrency and returns results in input order", async () => {
  const counters = { active: 0, peak: 0 };
  const agents = [fakeAgent("first", 15, counters), fakeAgent("second", 5, counters), fakeAgent("third", 5, counters)];
  let callbackCount = 0;
  const results = await runAsyncAgents(agents, { maxConcurrent: 2, onAllComplete: () => callbackCount++ });
  expect(counters.peak).toBe(2);
  expect(results.map((result) => result.messages[0]?.content)).toEqual(["first", "second", "third"]);
  expect(callbackCount).toBe(1);
});

test("runAsyncAgents handles an empty batch", async () => {
  const results = await runAsyncAgents([]);
  expect(results).toEqual([]);
});


test("Full-Duplex cancellation is terminal and notifies completion listeners", async () => {
  const provider = {
    type: "openai",
    model: "test-model",
    async *complete() {
      await Bun.sleep(40);
      yield { type: "text", content: "late response" };
      yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
    },
    async completeSync() { return ""; },
    async healthCheck() { return true; },
    async listModels() { return ["test-model"]; },
  } as any;
  const agent = createAsyncAgent({
    provider,
    systemPrompt: "test",
    model: "test-model",
    maxTokens: 64,
    tools: [],
    executeTool: async () => ({ content: "no tools" }),
    messages: [{ type: "user", content: "wait" }],
  });
  let completed: FullDuplexResult | undefined;
  agent.onComplete((result) => { completed = result; });
  await agent.start();
  await Bun.sleep(2);
  await agent.stop();
  expect(agent.getState().status).toBe("cancelled");
  expect(completed?.success).toBe(false);
  expect(completed?.stopReason).toBe("cancelled");
});


test("Full-Duplex stop is bounded when a provider ignores AbortSignal", async () => {
  const provider = {
    type: "openai",
    model: "test-model",
    async *complete() { await new Promise(() => {}); },
    async completeSync() { return ""; },
    async healthCheck() { return true; },
    async listModels() { return ["test-model"]; },
  } as any;
  const agent = createAsyncAgent({
    provider, systemPrompt: "test", model: "test-model", maxTokens: 64,
    tools: [], executeTool: async () => ({ content: "no tools" }),
    messages: [{ type: "user", content: "hang" }], stopTimeoutMs: 5,
  });
  await agent.start();
  await Bun.sleep(2);
  await agent.stop();
  expect(agent.getState().status).toBe("cancelled");
});
