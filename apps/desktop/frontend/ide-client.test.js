import { expect, test } from "bun:test";
import { createSessionRunner, shouldSubmit } from "./ide-client.js";

test("Enter submits and Shift+Enter creates a new line", () => {
  expect(shouldSubmit({ key: "Enter", shiftKey: false, isComposing: false })).toBe(true);
  expect(shouldSubmit({ key: "Enter", shiftKey: true, isComposing: false })).toBe(false);
  expect(shouldSubmit({ key: "Enter", shiftKey: false, isComposing: true })).toBe(false);
});

test("continues subsequent turns in the returned Nakata session", async () => {
  const calls = [];
  const runner = createSessionRunner(async (command, payload) => {
    calls.push([command, payload]);
    return { result: `answer ${calls.length}`, sessionId: "session-1", isError: false };
  });

  await runner.run({
    prompt: "first",
    cwd: "/tmp",
    permissionMode: "default",
    model: "deepseek-v4-pro",
  });
  await runner.run({ prompt: "second", cwd: "/tmp", permissionMode: "acceptEdits" });

  expect(calls[0]).toEqual([
    "run_svelka",
    {
      prompt: "first",
      cwd: "/tmp",
      permissionMode: "default",
      sessionId: null,
      model: "deepseek-v4-pro",
    },
  ]);
  expect(calls[1][1].sessionId).toBe("session-1");
});

test("streams run events and keeps the listener until the result line", async () => {
  const received = [];
  let listener = null;
  let unlistenCalls = 0;
  const runner = createSessionRunner(
    async () => ({ result: "done", sessionId: "s1", isError: false }),
    (channel, callback) => {
      listener = callback;
      return () => {
        unlistenCalls++;
      };
    },
  );

  const runPromise = runner.run({
    prompt: "hi",
    cwd: "/tmp",
    permissionMode: "default",
    onEvent: (event) => received.push(event.type),
  });
  listener({ runId: "r1", event: { type: "text", content: "x" } });
  listener({ runId: "r1", event: { type: "result", is_error: false } });
  await runPromise;

  expect(received).toEqual(["text", "result"]);
  expect(unlistenCalls).toBe(1);
});

test("keeps the event listener until after the invoke resolves (no early teardown)", async () => {
  // Regression: the runner used to schedule its teardown 2s after SUBSCRIBING.
  // Real runs routinely take longer than 2s to produce their first event
  // (e.g. a provider error at ~3s), so the subscription died first and the
  // whole stream was silently dropped. The listener must stay alive while the
  // invoke is pending (teardown only starts after it resolves).
  const received = [];
  let listener = null;
  let unlistenCalls = 0;
  let resolveInvoke;
  const runner = createSessionRunner(
    () =>
      new Promise((resolve) => {
        resolveInvoke = resolve;
      }),
    (channel, callback) => {
      listener = callback;
      return () => {
        unlistenCalls++;
      };
    },
  );

  const runPromise = runner.run({
    prompt: "hi",
    cwd: "/tmp",
    permissionMode: "default",
    onEvent: (event) => received.push(event.type),
  });
  // Let more than the old 2s subscribe-time window elapse before ANY event
  // arrives. The old implementation tore the subscription down here.
  await Bun.sleep(2300);
  expect(unlistenCalls).toBe(0);

  listener({ runId: "r1", event: { type: "text", content: "x" } });
  listener({ runId: "r1", event: { type: "result", is_error: false } });
  expect(received).toEqual(["text", "result"]);

  resolveInvoke({ result: "done", sessionId: "s1", isError: false });
  await runPromise;
  // The result event already tore the listener down exactly once.
  expect(unlistenCalls).toBe(1);
});

test("ignores streamed events from other runs by run id", async () => {
  const received = [];
  let listener = null;
  const runner = createSessionRunner(
    async () => ({ result: "done", sessionId: "s1", isError: false }),
    (channel, callback) => {
      listener = callback;
      return () => {};
    },
  );

  const runPromise = runner.run({
    prompt: "hi",
    cwd: "/tmp",
    permissionMode: "default",
    onEvent: (event) => received.push(event.type),
  });
  listener({ runId: "r1", event: { type: "text", content: "mine" } });
  listener({ runId: "r2", event: { type: "text", content: "theirs" } });
  listener({ runId: "r1", event: { type: "result", is_error: false } });
  await runPromise;

  expect(received).toEqual(["text", "result"]);
});

test("requestId correlates the stream deterministically across concurrent runs", async () => {
  const received = [];
  let payload = null;
  let listener = null;
  const runner = createSessionRunner(
    async (_command, args) => {
      payload = args;
      return { result: "done", sessionId: "s1", isError: false };
    },
    (channel, callback) => {
      listener = callback;
      return () => {};
    },
  );

  const runPromise = runner.run({
    prompt: "hi",
    cwd: "/tmp",
    permissionMode: "default",
    requestId: "ui-fixed-1",
    onEvent: (event) => received.push(event.type),
  });
  // Foreign events arrive BEFORE ours; strict correlation still routes only
  // our stream through.
  listener({ runId: "other-run", event: { type: "text", content: "foreign" } });
  listener({ runId: "ui-fixed-1", event: { type: "text", content: "mine" } });
  expect(runner.isRunning).toBe(true);
  await runner.stop();
  listener({
    runId: "ui-fixed-1",
    event: { type: "result", is_error: false },
  });
  await runPromise;

  // The correlation id reaches Rust as request_id and gates stop() even
  // before any streamed event arrives.
  expect(payload.requestId).toBe("ui-fixed-1");
  expect(received).toEqual(["text", "result"]);
});

test("stop without a pinned id is a safe no-op", async () => {
  const calls = [];
  const runner = createSessionRunner(async (command) => {
    calls.push(command);
    return { result: "done", sessionId: null, isError: false };
  });

  await runner.stop();
  expect(calls).toEqual([]);
});

test("new thread clears only the active session", async () => {
  const sessions = [];
  const runner = createSessionRunner(async (_command, payload) => {
    sessions.push(payload.sessionId);
    return { result: "ok", sessionId: "next-session", isError: false };
  });

  await runner.run({ prompt: "first", cwd: "/tmp", permissionMode: "plan" });
  runner.reset();
  await runner.run({ prompt: "fresh", cwd: "/tmp", permissionMode: "plan" });

  expect(sessions).toEqual([null, null]);
});
