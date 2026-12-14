import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { WireListener } from "./wire-listener.ts";
import { __publishWireInboundForTest, __setWireListenerForTest, waitRsiWireReply, waitWireReply } from "./wire-listener-singleton.ts";

const valid = "FINDINGS:\nA reproducible result.\nEVIDENCE:\nA local test passed.\nUNCERTAINTY:\nRemote behavior is unknown.\nNEXT_STEP:\nRepeat the test.\nHANDOFF_COMPLETE";
function harness() {
 const mk = () => { const e = new EventEmitter() as EventEmitter & { setEncoding: (encoding: string) => void }; e.setEncoding = () => {}; return e; };
 const child = new EventEmitter() as EventEmitter & { stdout: ReturnType<typeof mk>; stderr: ReturnType<typeof mk>; kill: () => void };
 child.stdout = mk(); child.stderr = mk(); child.kill = () => {};
 const listener = new WireListener({agent:"receiver",spawnFn: () => child as never,binExists: () => true,onInbound: __publishWireInboundForTest});
 listener.start(); __setWireListenerForTest(listener);
 return { child, listener, send: (from:string,id:string,replyTo:string,text:string) => child.stdout.emit("data",JSON.stringify({type:"reply",from,id,reply_to:replyTo,payload:text})+"\n") };
}
afterEach(() => __setWireListenerForTest(null));
describe("RSI verified Wire reply: real parser and buffered listener", () => {
 test("accepts a valid correlated buffered reply", async () => {
  const h=harness(); h.send("peer-a","r1","q1",valid);
  expect((await waitRsiWireReply("peer-a","q1",0))?.text).toBe(valid); h.listener.stop();
 });
 test("rejects malformed buffered reply without falling through", async () => {
  const h=harness(); h.send("peer-a","r2","q2","FINDINGS: unsupported claim");
  expect(await waitRsiWireReply("peer-a","q2",0)).toBeNull();
  expect(await waitWireReply("peer-a","q2",0)).toBeNull(); h.listener.stop();
 });
 test("non-RSI caller retains permissive backward-compatible behavior", async () => {
  const h=harness(); h.send("peer-a","r3","q3","ordinary response");
  expect((await waitWireReply("peer-a","q3",0))?.text).toBe("ordinary response"); h.listener.stop();
 });
 test("reports buffered malformed RSI replies as rejection, not timeout", async () => {
  const h = harness();
  const failures: string[] = [];
  h.send("peer-a", "invalid", "buffered", "FINDINGS: unsupported claim");
  expect(await waitRsiWireReply("peer-a", "buffered", 50, reason => failures.push(reason))).toBeNull();
  expect(failures).toEqual(["rejected"]);
  h.listener.stop();
 });
 test("reports live malformed RSI replies as rejection without waiting for timeout", async () => {
  const h = harness();
  const failures: string[] = [];
  const pending = waitRsiWireReply("peer-a", "live-bad", 1000, reason => failures.push(reason));
  h.send("peer-a", "live-invalid", "live-bad", "FINDINGS: unsupported claim");
  expect(await pending).toBeNull();
  expect(failures).toEqual(["rejected"]);
  h.listener.stop();
 });
 test("only enumerated rejection codes are exposed to diagnostics", async () => {
  const h = harness();
  let codes: readonly string[] | undefined;
  h.send("peer-a", "bad-codes", "codes", "FINDINGS: unsupported claim");
  expect(await waitRsiWireReply("peer-a", "codes", 10, (reason, reasons) => {
   expect(reason).toBe("rejected");
   codes = reasons;
  })).toBeNull();
  expect(codes).toContain("MISSING_REQUIRED_SECTION");
  expect(codes).toContain("MISSING_COMPLETION_MARKER");
  expect(codes).not.toContain("FINDINGS: unsupported claim");
  h.listener.stop();
 });
 test("diagnostic callback errors cannot break fail-closed return", async () => {
  const h = harness();
  h.send("peer-a", "bad-callback", "callback", "FINDINGS: unsupported claim");
  expect(await waitRsiWireReply("peer-a", "callback", 10, () => { throw Error("injected callback crash"); })).toBeNull();
  h.listener.stop();
 });
 test("reports missing RSI replies as timeout, not rejection", async () => {
  const h = harness();
  const failures: string[] = [];
  expect(await waitRsiWireReply("peer-a", "absent", 5, reason => failures.push(reason))).toBeNull();
  expect(failures).toEqual(["timeout"]);
  h.listener.stop();
 });
 test("does not report failure for valid replies", async () => {
  const h = harness();
  const failures: string[] = [];
  h.send("peer-a", "valid", "good", valid);
  expect((await waitRsiWireReply("peer-a", "good", 5, reason => failures.push(reason)))?.text).toBe(valid);
  expect(failures).toEqual([]);
  h.listener.stop();
 });
 test("wrong sender and request cannot satisfy a correlated RSI waiter", async () => {
  const h=harness(); h.send("peer-b","r4","q4",valid); h.send("peer-a","r5","wrong",valid);
  expect(await waitRsiWireReply("peer-a","q4",0)).toBeNull();
  h.send("peer-a","r6","q4",valid);
  expect((await waitRsiWireReply("peer-a","q4",0))?.id).toBe("r6"); h.listener.stop();
 });
});
