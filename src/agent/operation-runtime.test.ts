import { expect, test } from "bun:test";
import { LocalToolOperationManager } from "./operation-runtime.ts";
import type { ToolCall } from "../types/core.ts";

const call = (id: string, name = "Read"): ToolCall => ({
  id,
  name,
  input: {},
});

test("submit creates a running operation before execution settles", async () => {
  const manager = new LocalToolOperationManager();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const updates: string[] = [];
  manager.subscribe(({ operation }) => updates.push(operation.status));

  const operation = manager.submit(call("slow"), async () => {
    await pending;
    return { content: "done" };
  });

  expect(operation.status).toBe("running");
  expect(manager.get(operation.id)?.status).toBe("running");
  expect(updates).toEqual(["running"]);

  release();
  await expect(manager.wait(operation.id)).resolves.toEqual({ content: "done" });
  expect(manager.get(operation.id)?.status).toBe("completed");
  expect(updates).toEqual(["running", "completed"]);
});

test("failed execution becomes a terminal operation without throwing", async () => {
  const manager = new LocalToolOperationManager();
  const operation = manager.submit(call("broken"), async () => {
    throw new Error("boom");
  });

  await expect(manager.wait(operation.id)).resolves.toEqual({
    content: "boom",
    isError: true,
  });
  expect(manager.get(operation.id)?.status).toBe("failed");
});

test("multiple submitted operations overlap independently", async () => {
  const manager = new LocalToolOperationManager();
  const order: string[] = [];
  let releaseA!: () => void;
  let releaseB!: () => void;
  const a = new Promise<void>((resolve) => { releaseA = resolve; });
  const b = new Promise<void>((resolve) => { releaseB = resolve; });

  const first = manager.submit(call("a"), async () => {
    order.push("a:start");
    await a;
    order.push("a:done");
    return { content: "a" };
  });
  const second = manager.submit(call("b"), async () => {
    order.push("b:start");
    await b;
    order.push("b:done");
    return { content: "b" };
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(order).toEqual(["a:start", "b:start"]);

  releaseB();
  await manager.wait(second.id);
  releaseA();
  await manager.wait(first.id);
  expect(order).toEqual(["a:start", "b:start", "b:done", "a:done"]);
});

test("one manager keeps operation identity across separate submissions", async () => {
  const manager = new LocalToolOperationManager();
  const seen: string[] = [];
  manager.subscribe(({ operation }) => {
    seen.push(`${operation.toolCallId}:${operation.status}:v${operation.version}`);
  });

  const first = manager.submit(call("first"), async () => ({ content: "one" }));
  await manager.wait(first.id);

  const second = manager.submit(call("second"), async () => ({ content: "two" }));
  await manager.wait(second.id);

  expect(manager.get(first.id)?.status).toBe("completed");
  expect(manager.get(second.id)?.status).toBe("completed");
  expect(seen).toEqual([
    "first:running:v1",
    "first:completed:v2",
    "second:running:v1",
    "second:completed:v2",
  ]);
});

test("cancel marks a running operation as canceling without pretending the underlying tool was aborted", async () => {
  const manager = new LocalToolOperationManager();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });

  const operation = manager.submit(call("slow"), async () => {
    await pending;
    return { content: "late result" };
  });

  await manager.cancel(operation.id, "user canceled");
  expect(manager.get(operation.id)?.status).toBe("canceling");

  release();
  const result = await manager.wait(operation.id);
  expect(result).toEqual({
    content: "Tool operation canceled after execution settled.",
    isError: true,
  });
  expect(manager.get(operation.id)?.status).toBe("canceled");
});


test("settled operations can be drained without waiting on running siblings", async () => {
  const manager = new LocalToolOperationManager();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const slow = manager.submit(call("slow"), async () => { await blocked; return { content: "slow" }; });
  const fast = manager.submit(call("fast"), async () => ({ content: "fast" }));
  await manager.wait(fast.id);

  expect(manager.drainSettled().map((operation) => operation.toolCallId)).toEqual(["fast"]);
  expect(manager.get(slow.id)?.status).toBe("running");
  expect(manager.drainSettled()).toEqual([]);

  release();
  await manager.wait(slow.id);
  expect(manager.drainSettled().map((operation) => operation.toolCallId)).toEqual(["slow"]);
});


test("waitForSettled wakes for the next terminal operation without waiting for older work", async () => {
  const manager = new LocalToolOperationManager();
  let releaseSlow!: () => void;
  let releaseFast!: () => void;
  const slowBlock = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const fastBlock = new Promise<void>((resolve) => { releaseFast = resolve; });
  manager.submit(call("slow"), async () => { await slowBlock; return { content: "slow" }; });
  manager.submit(call("fast"), async () => { await fastBlock; return { content: "fast" }; });

  const next = manager.waitForSettled();
  releaseFast();
  expect((await next).toolCallId).toBe("fast");
  expect(manager.drainSettled()).toEqual([]);
  releaseSlow();
  expect((await manager.waitForSettled()).toolCallId).toBe("slow");
});


test("waitForSettled preserves every operation that settled before consumption", async () => {
  const manager = new LocalToolOperationManager();
  const first = manager.submit(call("first"), async () => ({ content: "first" }));
  const second = manager.submit(call("second"), async () => ({ content: "second" }));
  await Promise.all([manager.wait(first.id), manager.wait(second.id)]);

  const a = await manager.waitForSettled();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("second settlement was lost")), 25);
  try {
    const b = await manager.waitForSettled(abort.signal);
    expect([a.toolCallId, b.toolCallId]).toEqual(["first", "second"]);
  } finally {
    clearTimeout(timer);
  }
});
