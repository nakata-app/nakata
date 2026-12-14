import { expect, test } from "bun:test";
import { Readable, Writable } from "node:stream";
import { MAX_ACP_JSON_RPC_LINE_CHARS, Transport } from "./transport.ts";

function sink(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) { callback(); },
  });
}

test("oversized ACP line is discarded and following JSON-RPC frame is still read", async () => {
  const valid = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize" });
  const oversized = `{"jsonrpc":"2.0","method":"session/prompt","params":{"secret":"${"x".repeat(MAX_ACP_JSON_RPC_LINE_CHARS)}"}}`;
  const input = Readable.from([`${oversized}\n${valid}\n`]);
  const diagnostics: string[] = [];
  const transport = new Transport(input, sink(), (message) => diagnostics.push(message));
  const messages = [];
  for await (const message of transport.readMessages()) messages.push(message);

  expect(messages).toEqual([{ jsonrpc: "2.0", id: 7, method: "initialize" }]);
  expect(diagnostics.join("")).toContain("dropped oversized JSON-RPC line");
  expect(diagnostics.join("")).not.toContain("secret");
});

test("malformed ACP frame diagnostics never echo inbound content", async () => {
  const privateText = "SUPER_PRIVATE_ACP_PROMPT";
  const input = Readable.from([`not-json-${privateText}\n`]);
  const diagnostics: string[] = [];
  const transport = new Transport(input, sink(), (message) => diagnostics.push(message));
  const messages = [];
  for await (const message of transport.readMessages()) messages.push(message);

  expect(messages).toEqual([]);
  expect(diagnostics.join("")).toContain("dropped unparseable JSON-RPC line");
  expect(diagnostics.join("")).not.toContain(privateText);
});

test("aborting an outbound ACP request removes the pending response waiter", async () => {
  const transport = new Transport(Readable.from([]), sink(), () => {});
  const controller = new AbortController();
  const pending = transport.request(
    "session/request_permission",
    { sessionId: "s1" },
    controller.signal,
  );

  controller.abort(new Error("cancel permission wait"));
  let caught: unknown;
  try {
    await pending;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("cancel permission wait");
  expect(transport.resolveResponse({ jsonrpc: "2.0", id: 1, result: { late: true } })).toBe(false);
});
