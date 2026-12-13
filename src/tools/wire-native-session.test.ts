import { expect, test } from "bun:test";
import { createServer, createConnection, } from "node:net";
import { mkdtempSync, chmodSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { NativeSessionAdapter, assertPrivateSocket } from "./wire-native-session.ts";
async function fixture(handle: (frame: any, send: (frame: any) => void) => void) {
 // Short /tmp base, not tmpdir(): a Unix socket path must fit macOS's 104-byte
 // sun_path, and build-nakata.sh runs the suite under a long TMPDIR.
 const dir = mkdtempSync(join("/tmp", "npt-"));
 const path = join(dir, "peer.sock");
 const server = createServer((socket) => {
  let input = ""; socket.setEncoding("utf8");
  socket.on("data", (part) => { input += part; });
  socket.on("end", () => {
   if (!input.trim()) return;
   const frame = JSON.parse(input.trim());
   const send = (reply: any) => {
    const back = createConnection(String(frame.from).slice(4));
    back.on("error", () => {});
    back.on("connect", () => back.end(JSON.stringify(reply) + "\n"));
   };
   handle(frame, send);
  });
 });
 await new Promise<void>((resolve) => server.listen(path, resolve));
 chmodSync(path, 0o600);
 return { target: "uds:" + path, close: () => { server.close(); rmSync(dir, { recursive: true, force: true }); } };
}
test("push enters an existing socket and returns the full multiline reply", async () => {
 let target = "";
 const peer = await fixture((frame, send) => {
  expect(frame.msgV).toBe(1); expect(frame.message.content).toContain("line one\nline two");
  send({ type: "user", from: target, message: { content: "answer one\nanswer two" } });
 });
 target = peer.target;
 const adapter = new NativeSessionAdapter(target, "nakata");
 try { await adapter.start(); expect(await adapter.request("line one\nline two", 500)).toBe("answer one\nanswer two"); }
 finally { adapter.close(); peer.close(); }
});
test("delivered or held receipt is not reported as a completed answer", async () => {
 const peer = await fixture((frame, send) => send({ type: "control", action: "peer_message_status", orig_msg_id: frame.msg_id, status: "held" }));
 const adapter = new NativeSessionAdapter(peer.target, "nakata");
 try { await adapter.start(); await expect(adapter.request("hello", 30)).rejects.toThrow("did not answer"); }
 finally { adapter.close(); peer.close(); }
});
test("receiver refusal is propagated as failure", async () => {
 const peer = await fixture((frame, send) => send({ type: "control", action: "peer_message_status", orig_msg_id: frame.msg_id, status: "refused" }));
 const adapter = new NativeSessionAdapter(peer.target, "nakata");
 try { await adapter.start(); await expect(adapter.request("hello", 500)).rejects.toThrow("refused"); }
 finally { adapter.close(); peer.close(); }
});
test("a symlink or another user's namespace cannot be a native target", () => {
 expect(() => assertPrivateSocket("uds:relative.sock")).toThrow();
 expect(() => assertPrivateSocket("http://peer")).toThrow();
});


test("callback fits a long macOS socket namespace", async () => {
 const parent = mkdtempSync(join("/tmp", "ncs-"));
 const dir = join(parent, "d".repeat(65)); mkdirSync(dir, { mode: 0o700 });
 const path = join(dir, "p.sock"); const target = "uds:" + path;
 const server = createServer((socket) => {
  let input = ""; socket.setEncoding("utf8"); socket.on("data", (part) => { input += part; });
  socket.on("end", () => {
   if (!input.trim()) return;
   const frame = JSON.parse(input.trim());
   expect(Buffer.byteLength(String(frame.from).slice(4))).toBeLessThanOrEqual(103);
   const back = createConnection(String(frame.from).slice(4)); back.on("error", () => {});
   back.on("connect", () => back.end(JSON.stringify({ type: "user", from: target, message: { content: "ok" } }) + "\n"));
  });
 });
 await new Promise<void>((resolve) => server.listen(path, resolve)); chmodSync(path, 0o600);
 const adapter = new NativeSessionAdapter(target, "nakata");
 try { await adapter.start(); expect(await adapter.request("hello", 500)).toBe("ok"); }
 finally { adapter.close(); server.close(); rmSync(parent, { recursive: true, force: true }); }
});
