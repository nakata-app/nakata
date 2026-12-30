import { expect, test, beforeEach, afterEach } from "bun:test";
import type { RouterEvent } from "./router.ts";
import { createRouter } from "./router.ts";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDir } from "../session/store.ts";

let TEST_ROOT = "";
let TEST_CWD = "";
let TEST_HOME = "";

function cleanup() {
  if (TEST_ROOT) rmSync(TEST_ROOT, { recursive: true, force: true });
}

beforeEach(() => {
  cleanup();
  TEST_ROOT = mkdtempSync(join(tmpdir(), "svelka-router-test-"));
  TEST_CWD = join(TEST_ROOT, "cwd");
  TEST_HOME = join(TEST_ROOT, "home");
  mkdirSync(TEST_CWD, { recursive: true });
  mkdirSync(TEST_HOME, { recursive: true });
});
afterEach(cleanup);

test("Router creates long-lived session with global memory", () => {
	const router = createRouter(TEST_CWD, {}, TEST_HOME);
	const state = router.getState();

	expect(state.sessionId).toBeDefined();
	expect(state.cwd).toBe(TEST_CWD);
	expect(state.globalMemory).toBe("");
	expect(state.activeSubscriptions.size).toBe(0);
	expect(state.routingStats.totalRoutes).toBe(0);
});

test("Router fast-path routes GitHub events to code worker", async () => {
	const router = createRouter(TEST_CWD, {}, TEST_HOME);

	const event: RouterEvent = {
		taskId: "task-1",
		triggerType: "github",
		content: "Please review PR #42",
	};

	const decision = await router.route(event);

	expect(decision.action).toBe("route");
	expect(decision.workerType).toBe("code");
	expect(decision.reason).toContain("GitHub");
});

test("Router fast-path routes IM events to conversation worker", async () => {
	const router = createRouter(TEST_CWD, {}, TEST_HOME);

	const event: RouterEvent = {
		taskId: "task-2",
		triggerType: "im",
		content: "Hello, how are you?",
	};

	const decision = await router.route(event);

	expect(decision.action).toBe("route");
	expect(decision.workerType).toBe("conversation");
});

test("Router pass-through for existing subscription", async () => {
	const router = createRouter(TEST_CWD, {}, TEST_HOME);

	// First event creates subscription
	const event1: RouterEvent = {
		taskId: "task-3",
		triggerType: "github",
		content: "Implement feature X",
	};
	await router.route(event1);

	// Second event should pass through
	const event2: RouterEvent = {
		taskId: "task-3",
		triggerType: "github",
		content: "Also add tests",
	};
	const decision = await router.route(event2);

	expect(decision.action).toBe("pass_through");
	expect(router.getState().routingStats.passThroughRoutes).toBe(1);
});

test("Router tracks token usage stats", async () => {
	const router = createRouter(TEST_CWD, {}, TEST_HOME);

	await router.route({
		taskId: "task-4",
		triggerType: "manual",
		content: "Write a function to parse JSON",
	});

	const state = router.getState();
	expect(state.routingStats.totalRoutes).toBe(1);
	expect(state.routingStats.routerTokenUsage).toBeGreaterThan(0);
});

test("Router global memory accumulates completed tasks", async () => {
	const router = createRouter(TEST_CWD, { globalMemoryMaxTokens: 1000 }, TEST_HOME);

	await router.route({
		taskId: "task-5",
		triggerType: "manual",
		content: "First task",
	});
	router.completeSubscription("task-5", 500);

	await router.route({
		taskId: "task-6",
		triggerType: "manual",
		content: "Second task",
	});
	router.completeSubscription("task-6", 800);

	const state = router.getState();
	expect(state.globalMemory).toContain("task-5");
	expect(state.globalMemory).toContain("task-6");
});

test("Router rejects pass-through after timeout", async () => {
	const router = createRouter(TEST_CWD, { passThroughThresholdMs: 1 }, TEST_HOME);

	await router.route({
		taskId: "task-7",
		triggerType: "github",
		content: "Initial task",
	});

	await Bun.sleep(5);

	const decision = await router.route({
		taskId: "task-7",
		triggerType: "github",
		content: "Follow up",
	});

	// Should route again, not pass through (expired)
	expect(decision.action).toBe("route");
});

test("Router restores its durable session and subscriptions after restart", async () => {
  const first = createRouter(TEST_CWD, {}, TEST_HOME);
  const firstSessionId = first.getState().sessionId;
  await first.route({ taskId: "durable-task", triggerType: "github", content: "Implement durable state" });
  first.stop();

  const restored = createRouter(TEST_CWD, {}, TEST_HOME);
  expect(restored.getState().sessionId).toBe(firstSessionId);
  expect(restored.getState().routingStats.totalRoutes).toBe(1);
  expect(restored.getState().activeSubscriptions.has("durable-task")).toBe(true);
  restored.stop();
});


test("Router uses the injected classifier on the slow path", async () => {
  let receivedModel = "";
  const router = createRouter(TEST_CWD, { model: "router-small" }, TEST_HOME, async ({ event, model }) => {
    receivedModel = model;
    expect(event.taskId).toBe("classified-task");
    return {
      action: "route",
      workerType: "research",
      reason: "Model selected research specialist",
      contextSummary: "classified",
      estimatedTokens: 42,
    };
  });
  const decision = await router.route({ taskId: "classified-task", triggerType: "manual", content: "Explain this unfamiliar topic" });
  expect(receivedModel).toBe("router-small");
  expect(decision.workerType).toBe("research");
  expect(router.getState().routingStats.routerTokenUsage).toBe(42);
  router.stop();
});

test("Router ignores a symlinked .router-session pointer and recovers cleanly", async () => {
  const first = createRouter(TEST_CWD, {}, TEST_HOME);
  const firstId = first.getState().sessionId;
  await first.route({ taskId: "t-symlink", triggerType: "github", content: "Check symlink resilience" });
  first.stop();

  const dir = projectDir(TEST_CWD, TEST_HOME);
  const pointer = join(dir, ".router-session");
  const decoy = join(TEST_ROOT, "decoy-pointer");
  writeFileSync(decoy, "00000000-0000-4000-8000-000000000000\n");
  rmSync(pointer, { force: true });
  symlinkSync(decoy, pointer);

  const restored = createRouter(TEST_CWD, {}, TEST_HOME);
  expect(restored.getState().sessionId).toBe(firstId);
  expect(restored.getState().activeSubscriptions.has("t-symlink")).toBe(true);
  restored.stop();
});
