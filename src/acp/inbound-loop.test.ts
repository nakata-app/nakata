import { expect, test } from "bun:test";
import { runAcpInboundLoop } from "./inbound-loop.ts";
import type { JsonRpcMessage } from "./transport.ts";

async function* frames(items: JsonRpcMessage[]): AsyncGenerator<JsonRpcMessage> {
  for (const item of items) yield item;
}

test("ACP reader resolves permission responses while prompt dispatch is still running", async () => {
  let release!: () => void;
  const permission = new Promise<void>((resolve) => { release = resolve; });
  const order: string[] = [];
  const input: JsonRpcMessage[] = [
    { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1" } },
    { jsonrpc: "2.0", id: 99, result: { outcome: { outcome: "selected", optionId: "allow" } } },
  ];

  await runAcpInboundLoop(
    frames(input),
    (msg) => {
      if (msg.id === 99 && msg.method === undefined) {
        order.push("permission-response");
        release();
        return true;
      }
      return false;
    },
    async (msg) => {
      if (msg.method !== "session/prompt") return;
      order.push("prompt-start");
      await permission;
      order.push("prompt-end");
    },
  );

  expect(order).toEqual(["prompt-start", "permission-response", "prompt-end"]);
});

test("ACP cancel dispatch is not blocked behind an in-flight prompt", async () => {
  let cancel!: () => void;
  const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
  const order: string[] = [];
  const input: JsonRpcMessage[] = [
    { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1" } },
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } },
  ];

  await runAcpInboundLoop(
    frames(input),
    () => false,
    async (msg) => {
      if (msg.method === "session/prompt") {
        order.push("prompt-start");
        await cancelled;
        order.push("prompt-end");
      } else if (msg.method === "session/cancel") {
        order.push("cancel");
        cancel();
      }
    },
  );

  expect(order).toEqual(["prompt-start", "cancel", "prompt-end"]);
});


test("ACP steer interrupts immediately and queues replacement prompt after yield", async () => {
  let release!: () => void;
  const yielded = new Promise<void>((resolve) => { release = resolve; });
  const order: string[] = [];
  let promptCount = 0;
  const input: JsonRpcMessage[] = [
    { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "first" }] } },
    { jsonrpc: "2.0", id: 2, method: "session/steer", params: { sessionId: "s1", prompt: [{ type: "text", text: "new direction" }] } },
  ];

  await runAcpInboundLoop(frames(input), () => false, async (msg) => {
    if (msg.method === "session/steer") {
      order.push("steer");
      release();
      return;
    }
    if (msg.method === "session/prompt") {
      promptCount++;
      order.push(promptCount === 1 ? "first-start" : "replacement-start");
      if (promptCount === 1) {
        await yielded;
        order.push("first-yield");
      }
    }
  });

  expect(order).toEqual(["first-start", "steer", "first-yield", "replacement-start"]);
  expect(promptCount).toBe(2);
});

test("multiple steer messages remain serialized without double-running replacements", async () => {
  let release!: () => void;
  const yielded = new Promise<void>((resolve) => { release = resolve; });
  const prompts: string[] = [];
  let steers = 0;
  const input: JsonRpcMessage[] = [
    { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "first" }] } },
    { jsonrpc: "2.0", id: 2, method: "session/steer", params: { sessionId: "s1", prompt: [{ type: "text", text: "second" }] } },
    { jsonrpc: "2.0", id: 3, method: "session/steer", params: { sessionId: "s1", prompt: [{ type: "text", text: "third" }] } },
  ];

  await runAcpInboundLoop(frames(input), () => false, async (msg) => {
    if (msg.method === "session/steer") {
      steers++;
      if (steers === 1) release();
      return;
    }
    if (msg.method === "session/prompt") {
      const blocks = (msg.params as any)?.prompt ?? [];
      prompts.push(blocks[0]?.text ?? "");
      if (prompts.length === 1) await yielded;
    }
  });

  expect(steers).toBe(2);
  expect(prompts).toEqual(["first", "second", "third"]);
});

test("rejected prompt dispatch does not become an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    async function* slowStream(): AsyncGenerator<JsonRpcMessage> {
      yield { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1" } };
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await runAcpInboundLoop(slowStream(), () => false, async () => {
      throw new Error("dispatch failed");
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  expect(unhandled).toHaveLength(0);
});
