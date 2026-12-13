import { expect, test, beforeEach, afterEach } from "bun:test";
import { createSession, appendMessage, readSession } from "../session/store.ts";
import { Worker, restoreWorker, restoreWorkerState, type SpawnWorkerOptions, WORKER_TYPE_CONFIGS } from "./worker.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationMessage } from "../types/core.ts";

let TEST_ROOT = "";
let TEST_CWD = "";
let TEST_HOME = "";

function cleanup() {
  if (TEST_ROOT) rmSync(TEST_ROOT, { recursive: true, force: true });
}

beforeEach(() => {
  cleanup();
  TEST_ROOT = mkdtempSync(join(tmpdir(), "svelka-worker-test-"));
  TEST_CWD = join(TEST_ROOT, "cwd");
  TEST_HOME = join(TEST_ROOT, "home");
  mkdirSync(TEST_CWD, { recursive: true });
  mkdirSync(TEST_HOME, { recursive: true });
});
afterEach(cleanup);

test("Worker config registry has all expected types", () => {
  expect(WORKER_TYPE_CONFIGS.code).toBeDefined();
  expect(WORKER_TYPE_CONFIGS.research).toBeDefined();
  expect(WORKER_TYPE_CONFIGS.conversation).toBeDefined();
  expect(WORKER_TYPE_CONFIGS.maintenance).toBeDefined();
  expect(WORKER_TYPE_CONFIGS.verifier).toBeDefined();
});

test("Worker type config maps correctly", () => {
  expect(WORKER_TYPE_CONFIGS.code.workerType).toBe("code");
  expect(WORKER_TYPE_CONFIGS.research.workerType).toBe("research");
  expect(WORKER_TYPE_CONFIGS.conversation.workerType).toBe("conversation");
});

test("Worker session creation via store", () => {
  const session = createSession(TEST_CWD, TEST_HOME);
  expect(session.id).toBeDefined();
  // Path is a hash-based path, not containing cwd directly
  expect(session.path).toContain(".svelka");
});

test("Worker state persistence round-trip", () => {
  const session = createSession(TEST_CWD, TEST_HOME);

  const state = {
    sessionId: session.id,
    taskId: "task-123",
    workerType: "code",
    cwd: TEST_CWD,
    createdAt: Date.now(),
    startedAt: Date.now(),
    completedAt: Date.now() + 10000,
    status: "completed",
    result: {
      summary: "Task completed successfully",
      confidence: 95,
      findings: "Found and fixed the bug",
      isError: false,
    },
    tokensUsed: { input: 1000, output: 500 },
  };

  const msg: ConversationMessage = {
    type: "system",
    content: `WORKER_STATE:${JSON.stringify(state)}`,
  };

  appendMessage({ id: session.id, path: session.path }, msg);

  const messages = readSession(session.id, TEST_CWD, TEST_HOME);
  const restored = messages.find(m => m.type === "system" && m.content.startsWith("WORKER_STATE:"));

  expect(restored).toBeDefined();
  if (restored) {
    const parsed = JSON.parse(restored.content.slice("WORKER_STATE:".length));
    expect(parsed.taskId).toBe("task-123");
    expect(parsed.result.confidence).toBe(95);
    expect(parsed.tokensUsed.input).toBe(1000);
  }
});

test("Worker checkpoints its real session path and restores interrupted work", () => {
  const options = {
    taskId: "recover-me",
    task: "resume this exact task",
    consumedEventIds: ["evt-already-in-task"],
    workerType: "code",
    cwd: TEST_CWD,
    home: TEST_HOME,
    provider: {} as SpawnWorkerOptions["provider"],
    baseRegistry: {} as SpawnWorkerOptions["baseRegistry"],
    baseCtx: { cwd: TEST_CWD, env: {}, readFileState: new Map() },
  } satisfies SpawnWorkerOptions;
  const original = new Worker(options, { model: "test-model" });
  const saved = restoreWorkerState(original.getSessionId(), TEST_CWD, TEST_HOME);

  expect(saved?.status).toBe("pending");
  expect(saved?.task).toBe("resume this exact task");
  expect(saved?.config.model).toBe("test-model");
  expect(saved?.consumedEventIds).toEqual(["evt-already-in-task"]);

  const restored = restoreWorker({ ...options, taskId: undefined }, original.getSessionId());
  expect(restored?.getSessionId()).toBe(original.getSessionId());
  expect(restored?.getState().task).toBe("resume this exact task");
  expect(restored?.getState().status).toBe("pending");
});
