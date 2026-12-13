import { expect, test } from "bun:test";
import { appendMessage, listSessions, readSession } from "../session/store.ts";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { createRouter } from "./router.ts";
import { Worker } from "./worker.ts";
import { createSubscriptionManager } from "./subscription.ts";
import { SuperAgent } from "./super-agent.ts";

function testProvider(): LLMProvider {
  return {
    type: "openai",
    model: "test-model",
    async *complete(request: unknown) {
      const isRouter = JSON.stringify(request).includes("You are Nakata's task router");
      yield {
        type: "text",
        content: isRouter
          ? '{"action":"route","workerType":"research","reason":"Research task","estimatedTokens":7}'
          : 'Completed.\nSUMMARY: Follow-up processed.\nCONFIDENCE: 90\nFINDINGS: Read-only analysis complete.\nSVELKA_EVIDENCE: {"summary":"analysis complete","claims":[{"claim":"task reviewed","evidence":["test fixture"]}],"verification":["read"],"uncertainties":[]}',
      };
      yield { type: "done", stopReason: "stop", usage: { input: 12, output: 8 } };
    },
    async completeSync() { return ""; },
    async healthCheck() { return true; },
    async listModels() { return ["test-model"]; },
  } as unknown as LLMProvider;
}

test("SuperAgent restores an interrupted Worker and drains queued follow-ups", async () => {
  const root = mkdtempSync(join(tmpdir(), "svelka-super-agent-recovery-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  const provider = testProvider();
  const registry = new ToolRegistry();
  const baseCtx = { cwd, env: {}, readFileState: new Map<string, { content: string; timestamp: number }>() };

  try {
    const router = createRouter(cwd, {}, home);
    await router.route({ taskId: "recover-task", triggerType: "github", content: "Review the repository" });
    const worker = new Worker({
      taskId: "recover-task", task: "Review the repository", workerType: "code", cwd, home,
      provider, baseRegistry: registry, baseCtx,
    }, { model: "test-model", profile: "scout" });
    const workerSession = listSessions(cwd, home).find((session) => session.id === worker.getSessionId());
    expect(workerSession).toBeDefined();
    const interrupted = { ...worker.getState(), status: "running" as const, startedAt: Date.now() };
    appendMessage({ id: worker.getSessionId(), path: workerSession!.path }, {
      type: "system", content: `WORKER_STATE:${JSON.stringify(interrupted)}`,
    });
    router.bindWorkerSession("recover-task", worker.getSessionId());
    const subscriptions = createSubscriptionManager(router.getSession().id, {}, cwd, home);
    subscriptions.subscribe("recover-task", worker.getSessionId(), "github");
    subscriptions.recordQueuedEvent({ taskId: "recover-task", triggerType: "github", content: "Persisted follow-up from before restart" });
    router.stop();

    const agent = new SuperAgent({ cwd, home, provider, baseRegistry: registry, baseCtx });
    const decision = await agent.processEvent({ taskId: "recover-task", triggerType: "github", content: "Also verify the result" });
    expect(decision.action).toBe("pass_through");
    await agent.waitForIdle();
    expect(agent.getState().activeWorkers).toBe(0);
    expect(agent.getTaskResult("recover-task")?.isError).toBe(false);
    expect(agent.getState().router.activeSubscriptions.has("recover-task")).toBe(false);
    const persistedWorkerStates = listSessions(cwd, home).flatMap((session) => readSession(session.id, cwd, home)
      .filter((message) => message.type === "system" && message.content.startsWith("WORKER_STATE:"))
      .map((message) => JSON.parse(message.content.slice("WORKER_STATE:".length))));
    expect(persistedWorkerStates.some((state) => state.consumedEventIds?.length === 2)).toBe(true);
    await agent.stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("SuperAgent inherits the selected model for routing and execution unless overridden", async () => {
  const root = mkdtempSync(join(tmpdir(), "svelka-super-agent-router-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  const agent = new SuperAgent({
    cwd, home, provider: testProvider(), baseRegistry: new ToolRegistry(),
    baseCtx: { cwd, env: {}, readFileState: new Map() },
  });
  try {
    expect(agent.getModelAssignments()).toEqual({ routing: "test-model", execution: "test-model" });
    const decision = await agent.processEvent({ taskId: "slow-path", triggerType: "manual", content: "Please research an unfamiliar scientific topic" });
    expect(decision.action).toBe("route");
    expect(decision.workerType).toBe("research");
    await agent.waitForIdle();
    expect(agent.getState().activeWorkers).toBe(0);
  } finally {
    await agent.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("SuperAgent supports explicit routing and execution model overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "svelka-super-agent-models-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  const agent = new SuperAgent({
    cwd, home, provider: testProvider(), baseRegistry: new ToolRegistry(),
    baseCtx: { cwd, env: {}, readFileState: new Map() },
  }, { router: { model: "route-tier" }, worker: { model: "execution-tier" } });
  try {
    expect(agent.getModelAssignments()).toEqual({ routing: "route-tier", execution: "execution-tier" });
  } finally {
    await agent.stop();
    rmSync(root, { recursive: true, force: true });
  }
});



test("SuperAgent watchdog restarts a stalled read-only Worker from its checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "svelka-super-agent-watchdog-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  let calls = 0;
  const provider = {
    type: "openai",
    model: "test-model",
    async *complete() {
      calls++;
      if (calls === 1) await Bun.sleep(800);
      yield { type: "text", content: 'SUMMARY: Recovered.\nCONFIDENCE: 90\nFINDINGS: Worker completed after watchdog restart.\nSVELKA_EVIDENCE: {"summary":"recovered","claims":[{"claim":"read-only task completed","evidence":["test"]}],"verification":["read"],"uncertainties":[]}' };
      yield { type: "done", stopReason: "stop", usage: { input: 3, output: 4 } };
    },
    async completeSync() { return ""; },
    async healthCheck() { return true; },
    async listModels() { return ["test-model"]; },
  } as unknown as LLMProvider;
  const agent = new SuperAgent({
    cwd, home, provider, baseRegistry: new ToolRegistry(),
    baseCtx: { cwd, env: {}, readFileState: new Map() },
  }, {
    watchdog: {
      checkIntervalMs: 50,
      outputCheckWindowMs: 300,
      staleTaskThresholdMs: 400,
      maxConsecutiveUnhealthy: 20,
      recoveryActions: [{ type: "restart_worker", maxRetries: 1 }],
    },
  });
  try {
    const decision = await agent.processEvent({ taskId: "watchdog-restart", triggerType: "github", content: "Inspect safely" });
    expect(decision.action).toBe("route");
    await agent.waitForIdle(10_000);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(agent.getState().activeWorkers).toBe(0);
    expect(agent.getState().router.activeSubscriptions.has("watchdog-restart")).toBe(false);
  } finally {
    await agent.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("SuperAgent speculativePrefetch and searchContextHistory operate across active sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "svelka-super-agent-spec-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });

  const provider = {
    type: "openai",
    model: "test-model",
    async *complete() {
      yield { type: "text", content: 'SUMMARY: Initial run.\nCONFIDENCE: 90\nFINDINGS: Initial task settled.\nSVELKA_EVIDENCE: {"summary":"done","claims":[],"verification":[],"uncertainties":[]}' };
      yield { type: "done", stopReason: "stop", usage: { input: 2, output: 2 } };
    },
    async completeSync() { return ""; },
    async healthCheck() { return true; },
    async listModels() { return ["test-model"]; },
  } as unknown as LLMProvider;

  const agent = new SuperAgent({
    cwd, home, provider, baseRegistry: new ToolRegistry(),
    baseCtx: { cwd, env: {}, readFileState: new Map() },
  });

  try {
    // 1. Initial event routes and spawns a worker
    const decision1 = await agent.processEvent({ taskId: "spec-task", triggerType: "github", content: "Initial PR" });
    expect(decision1.action).toBe("route");

    // 2. Speculatively prefetch likely next follow-up
    const prefetchResults = await agent.speculativePrefetch(
      "spec-task",
      [{ taskId: "spec-task", triggerType: "github", content: "Run integration tests" }],
      async (predicted) => ({
        summary: "Integration tests pre-warmed",
        findings: "Test suite ready to execute",
      }),
    );

    expect(prefetchResults.length).toBe(1);
    expect(prefetchResults[0]?.findings).toBe("Test suite ready to execute");

    // 3. Second event matching prefetch arrives
    const decision2 = await agent.processEvent({ taskId: "spec-task", triggerType: "github", content: "Run integration tests" });
    expect(decision2.action).toBe("pass_through");
    expect(decision2.speculativeHit).toBe(true);

    // 4. Query Chain of Recall history
    const recallMatches = await agent.searchContextHistory("spec-task", { query: "integration" });
    expect(recallMatches.length).toBeGreaterThanOrEqual(1);
    expect(recallMatches[0]?.content).toContain("integration tests");
  } finally {
    await agent.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
