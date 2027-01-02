import { expect, test, beforeEach, afterEach } from "bun:test";
import { createSubscriptionManager, type SpeculativeResult, } from "./subscription.ts";
import { createRouter } from "./router.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let TEST_ROOT = "";
let TEST_CWD = "";
let TEST_HOME = "";

function cleanup() {
  if (TEST_ROOT) rmSync(TEST_ROOT, { recursive: true, force: true });
}

beforeEach(() => {
  cleanup();
  TEST_ROOT = mkdtempSync(join(tmpdir(), "svelka-subscription-test-"));
  TEST_CWD = join(TEST_ROOT, "cwd");
  TEST_HOME = join(TEST_ROOT, "home");
  mkdirSync(TEST_CWD, { recursive: true });
  mkdirSync(TEST_HOME, { recursive: true });
});
afterEach(cleanup);

test("SubscriptionManager creates and tracks subscriptions", () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);

  const sub = manager.subscribe("task-1", "worker-code-1", "github");

  expect(sub.taskId).toBe("task-1");
  expect(sub.workerSessionId).toBe("worker-code-1");
  expect(sub.triggerType).toBe("github");
  expect(sub.status).toBe("active");
  expect(sub.eventCount).toBe(1);
});

test("SubscriptionManager pass-through for same task within time window", async () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);

  // First event creates subscription
  const event1 = {
    taskId: "task-1",
    triggerType: "github",
    content: "Implement feature",
  };
  const decision1 = await manager.processEvent(event1);
  expect(decision1.action).toBe("route");
  manager.subscribe("task-1", "real-worker-session", "github");

  // Second event should pass through
  const event2 = {
    taskId: "task-1",
    triggerType: "github",
    content: "Add tests",
  };
  const decision2 = await manager.processEvent(event2);
  expect(decision2.action).toBe("pass_through");
  expect(decision2.estimatedTokens).toBe(0);
});

test("SubscriptionManager rejects pass-through after timeout", async () => {
  const manager = createSubscriptionManager("router-1", { passThroughThresholdMs: 100 }, TEST_CWD, TEST_HOME);

  await manager.processEvent({
    taskId: "task-1",
    triggerType: "github",
    content: "Initial",
  });
  manager.subscribe("task-1", "real-worker-session", "github");

  // Manually expire
  const sub = manager.getSubscription("task-1");
  if (sub) sub.lastEventAt = Date.now() - 200;

  const decision = await manager.processEvent({
    taskId: "task-1",
    triggerType: "github",
    content: "Follow up",
  });
  expect(decision.action).toBe("route");
});

test("SubscriptionManager rejects pass-through for different trigger type", async () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);

  await manager.processEvent({
    taskId: "task-1",
    triggerType: "github",
    content: "Code task",
  });
  manager.subscribe("task-1", "real-worker-session", "github");

  const decision = await manager.processEvent({
    taskId: "task-1",
    triggerType: "im",  // different trigger type
    content: "Chat message",
  });
  expect(decision.action).toBe("route");
});

test("SubscriptionManager complete removes subscription", () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);

  manager.subscribe("task-1", "worker-1", "github");
  manager.complete("task-1", 1000);

  expect(manager.getSubscription("task-1")).toBeUndefined();
});

test("SubscriptionManager fail removes subscription", () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);

  manager.subscribe("task-1", "worker-1", "github");
  manager.fail("task-1", "Worker crashed");

  expect(manager.getSubscription("task-1")).toBeUndefined();
});

test("SubscriptionManager stats tracking", async () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);

  await manager.processEvent({ taskId: "t1", triggerType: "github", content: "a" });
  manager.subscribe("t1", "worker-1", "github");
  await manager.processEvent({ taskId: "t1", triggerType: "github", content: "b" });
  await manager.processEvent({ taskId: "t2", triggerType: "im", content: "c" });
  manager.subscribe("t2", "worker-2", "im");

  const stats = manager.getStats();
  expect(stats.active).toBe(2);
  expect(stats.totalEvents).toBe(3);
});

test("SubscriptionManager spill threshold triggers context spill", async () => {
  const manager = createSubscriptionManager("router-1", { 
    spillThresholdTokens: 50,  // very low threshold
    recallDepth: 2 
  }, TEST_CWD, TEST_HOME);

  manager.subscribe("task-1", "worker-1", "github");
  // Add events that exceed spill threshold
  for (let i = 0; i < 5; i++) {
    await manager.processEvent({
      taskId: "task-1",
      triggerType: "github",
      content: "x".repeat(100),  // ~25 tokens each
    });
  }

  const sub = manager.getSubscription("task-1");
  expect(sub).toBeDefined();
  if (sub) {
    expect(sub.spilledContextRefs.length).toBeGreaterThan(0);
    const recalled = await manager.recallContext("task-1", 10);
    expect(recalled.length).toBe(5);
    expect(recalled.map((event) => event.content)).toEqual(Array.from({ length: 5 }, () => "x".repeat(100)));
  }
});

test("Subscription context and spill references survive a manager restart", async () => {
  const router = createRouter(TEST_CWD, {}, TEST_HOME);
  const manager = createSubscriptionManager(router.getSession().id, { spillThresholdTokens: 1, recallDepth: 1 }, TEST_CWD, TEST_HOME);
  manager.subscribe("durable-sub", "worker-session-1", "manual");
  manager.recordQueuedEvent({ taskId: "durable-sub", triggerType: "manual", content: "first event" });
  manager.recordQueuedEvent({ taskId: "durable-sub", triggerType: "manual", content: "second event" });

  const restored = createSubscriptionManager(router.getSession().id, { spillThresholdTokens: 1, recallDepth: 1 }, TEST_CWD, TEST_HOME);
  expect(restored.getSubscription("durable-sub")?.workerSessionId).toBe("worker-session-1");
  const recalled = await restored.recallContext("durable-sub", 10);
  expect(recalled.map((event) => event.content)).toEqual(["first event", "second event"]);
  const queued = await restored.getQueuedEvents("durable-sub");
  expect(queued.map((event) => event.eventId)).toEqual(recalled.map((event) => event.eventId));
  router.stop();
});

test("speculativeExecute pre-fetches and generates cache hit on subsequent pass-through", async () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);
  manager.subscribe("task-spec", "worker-spec-1", "github");

  // Run speculative execution with a runner
  const results = await manager.speculativeExecute(
    "task-spec",
    [
      { taskId: "task-spec", triggerType: "github", content: "Run tests on auth module" },
      { taskId: "task-spec", triggerType: "github", content: "Run lint check" },
    ],
    async (predicted, context) => {
      return {
        summary: `Pre-checked ${predicted.content}`,
        findings: "All 12 auth tests passing",
        estimatedTokens: 15,
      };
    },
  );

  expect(results.length).toBe(2);
  expect(results[0]?.findings).toBe("All 12 auth tests passing");

  // Direct lookup from cache
  const cached = manager.getSpeculativeResult("task-spec", "github", "Run tests on auth module");
  expect(cached).toBeDefined();
  expect(cached?.summary).toBe("Pre-checked Run tests on auth module");

  // Process event matching the pre-fetched event
  const decision = await manager.processEvent({
    taskId: "task-spec",
    triggerType: "github",
    content: "Run tests on auth module",
  });

  expect(decision.action).toBe("pass_through");
  expect(decision.speculativeHit).toBe(true);
  expect((decision.speculativeResult as SpeculativeResult)?.findings).toBe("All 12 auth tests passing");
  expect(decision.reason).toContain("Speculative cache hit");
});

test("speculativeExecute cache expires after timeout and clears on complete", async () => {
  const manager = createSubscriptionManager("router-1", { speculativeTimeoutMs: 50 }, TEST_CWD, TEST_HOME);
  manager.subscribe("task-exp", "worker-1", "ci");

  await manager.speculativeExecute("task-exp", [
    { taskId: "task-exp", triggerType: "ci", content: "CI rerun" },
  ]);

  expect(manager.getSpeculativeResult("task-exp", "ci", "CI rerun")).toBeDefined();

  // Wait for expiry
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(manager.getSpeculativeResult("task-exp", "ci", "CI rerun")).toBeUndefined();

  // New item, then complete task
  await manager.speculativeExecute("task-exp", [
    { taskId: "task-exp", triggerType: "ci", content: "CI fresh" },
  ]);
  manager.complete("task-exp", 500);
  expect(manager.getSpeculativeResult("task-exp", "ci", "CI fresh")).toBeUndefined();
});

test("searchRecallContext queries across in-memory and spilled events by text and triggerType", async () => {
  const manager = createSubscriptionManager("router-1", {
    spillThresholdTokens: 40,
    recallDepth: 2,
  }, TEST_CWD, TEST_HOME);

  manager.subscribe("task-recall", "worker-1", "github");

  // Add 4 events: some will spill to disk, some stay in memory
  manager.recordQueuedEvent({ taskId: "task-recall", triggerType: "github", content: "Database migration error: syntax error in SQL" });
  manager.recordQueuedEvent({ taskId: "task-recall", triggerType: "github", content: "Worker restarted successfully" });
  manager.recordQueuedEvent({ taskId: "task-recall", triggerType: "ci", content: "CI build passed for commit 123" });
  manager.recordQueuedEvent({ taskId: "task-recall", triggerType: "github", content: "Database migration retry: applied migration 004" });

  // Query 1: search for 'Database'
  const dbMatches = await manager.searchRecallContext("task-recall", { query: "Database" });
  expect(dbMatches.length).toBe(2);
  expect(dbMatches[0]?.content).toContain("syntax error");
  expect(dbMatches[1]?.content).toContain("applied migration 004");

  // Query 2: filter by triggerType 'ci'
  const ciMatches = await manager.searchRecallContext("task-recall", { triggerType: "ci" });
  expect(ciMatches.length).toBe(1);
  expect(ciMatches[0]?.content).toContain("CI build passed");

  // Query 3: limit results
  const limited = await manager.searchRecallContext("task-recall", { query: "migration", maxResults: 1 });
  expect(limited.length).toBe(1);
  expect(limited[0]?.content).toContain("applied migration 004");
});

test("searchRecallContext supports metadata matching when includeMetadata is true", async () => {
  const manager = createSubscriptionManager("router-1", {}, TEST_CWD, TEST_HOME);
  manager.subscribe("task-meta", "worker-1", "webhook");

  await manager.processEvent({
    taskId: "task-meta",
    triggerType: "webhook",
    content: "Webhook received",
    metadata: { commitSha: "abcde7890", repo: "frontend-app" },
  });

  const withoutMeta = await manager.searchRecallContext("task-meta", { query: "abcde7890", includeMetadata: false });
  expect(withoutMeta.length).toBe(0);

  const withMeta = await manager.searchRecallContext("task-meta", { query: "abcde7890", includeMetadata: true });
  expect(withMeta.length).toBe(1);
  expect(withMeta[0]?.metadata?.commitSha).toBe("abcde7890");
});

test("spilled events cache invalidates on external file append, handles corrupt/missing spill files, and deduplicates via Set", async () => {
  const { appendFileSync, writeFileSync } = await import("node:fs");
  const { appendMessage, getSessionEntry, resolveSessionPath } = await import("../session/store.ts");

  const manager = createSubscriptionManager(
    "router-cache",
    { spillThresholdTokens: 50, recallDepth: 2 },
    TEST_CWD,
    TEST_HOME,
  );
  const sub = manager.subscribe("task-cache", "worker-1", "ci");

  for (let i = 0; i < 6; i++) {
    await manager.processEvent({
      taskId: "task-cache",
      eventId: `evt-${i}`,
      triggerType: "ci",
      content: `Build payload ${i} ${"x".repeat(80)}`,
    });
  }
  expect(sub.spilledContextRefs.length).toBe(1);

  // Warm cache & verify recall
  const initialRecall = await manager.getQueuedEvents("task-cache");
  expect(initialRecall.length).toBe(6);

  // Duplicate eventId in spilled events must be deduplicated
  const dupDecision = await manager.processEvent({
    taskId: "task-cache",
    eventId: "evt-0",
    triggerType: "ci",
    content: "duplicate",
  });
  expect(dupDecision.reason).toBe("Duplicate event already recorded");

  // External append to spill file must invalidate stat guard (size/mtimeMs)
  const spillId = sub.spilledContextRefs[0]!;
  const spillPath = getSessionEntry(spillId, TEST_CWD, TEST_HOME)?.path ?? resolveSessionPath(TEST_CWD, spillId, TEST_HOME);
  const externalEv = {
    type: "event",
    taskId: "task-cache",
    eventId: "evt-external",
    triggerType: "ci",
    content: "External appended event",
    timestamp: Date.now(),
  };
  appendMessage(
    { id: spillId, path: spillPath },
    { type: "system", content: `SUBSCRIPTION_SPILL:${JSON.stringify([externalEv])}` },
  );
  // Corrupt line appended too — should be skipped without throwing
  appendFileSync(spillPath, `${JSON.stringify({ type: "system", content: "SUBSCRIPTION_SPILL:{broken" })}\n`);

  const afterExternal = await manager.getQueuedEvents("task-cache");
  expect(afterExternal.some((e) => e.eventId === "evt-external")).toBe(true);

  // Missing spill file must not crash and must not cache stale failure
  writeFileSync(spillPath, "");
  const afterTruncate = await manager.getQueuedEvents("task-cache");
  expect(afterTruncate.length).toBe(sub.contextBuffer.length);

  // Unsubscribe cleans up cache
  expect(manager.unsubscribe("task-cache")).toBe(true);
});
