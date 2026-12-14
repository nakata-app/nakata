import { expect, test } from "bun:test";
import { HttpSessionAdapter, runBridgeCommand } from "./wire-agent-bridge.ts";
test("worker returns full stdout and keeps diagnostic stderr out of its answer", async () => {
 const answer = await runBridgeCommand("printf 'first\\nsecond\\n'; printf 'warning' >&2; : {PROMPT}", "hello", 8000);
 expect(answer).toEqual({ text: "first\nsecond", failed: false });
});
test("message content stays data even with shell metacharacters", async () => {
 const text = 'literal $(echo injected) `echo injected` "quotes"\nline two';
 const answer = await runBridgeCommand("printf '%s' {PROMPT}", text, 8000);
 expect(answer).toEqual({ text, failed: false });
});
test("nonzero exit is a failed reply rather than a bogus successful answer", async () => {
 const answer = await runBridgeCommand("printf 'diagnostic' >&2; : {PROMPT}; exit 7", "hello", 8000);
 expect(answer).toEqual({ text: "diagnostic", failed: true });
});
test("timeout terminates an owned worker group", async () => {
 const answer = await runBridgeCommand("sleep 30; : {PROMPT}", "hello", 20);
 expect(answer.failed).toBe(true);
 expect(answer.text).toContain("timed out");
});

test("HTTP session pushes concurrent messages to one existing session without polling", async () => {
 const seen: Array<{ path: string; body: { noReply: boolean; parts: unknown[] } }> = [];
 const resolvers: Array<() => void> = [];
 const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
  const path = new URL(request.url).pathname;
  if (request.method === "GET") return Response.json({ id: "ses_test" });
  seen.push({ path, body: await request.json() });
  await new Promise<void>((resolve) => resolvers.push(resolve));
  return Response.json({ parts: [{ type: "text", text: "42" }] });
 } });
 const adapter = new HttpSessionAdapter(`http://127.0.0.1:${server.port}`, "ses_test");
 try {
  await adapter.start();
  const first = adapter.request("first"), second = adapter.request("second"), passive = adapter.request("reply", false);
  const deadline = Date.now() + 8000;
  while (seen.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(seen.length).toBe(3);
  expect(seen.every((request) => request.path === "/session/ses_test/message")).toBe(true);
  expect(seen.filter((request) => request.body.noReply).length).toBe(1);
  for (const resolve of resolvers) resolve();
  expect(await Promise.all([first, second, passive])).toEqual(["42", "42", ""]);
 } finally { adapter.close(); for (const resolve of resolvers) resolve(); await server.stop(true); }
});
