import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { AdaptiveDiagnostics } from "./adaptive-diagnostics.ts";
import { learnFromCompletedTurn } from "./adaptive-runtime.ts";
describe("adaptive runtime isolation", () => {
 test("disabled learning does not call model", async () => { let called = false; const result = await learnFromCompletedTurn({ home: mkdtempSync(join(tmpdir(), "taste-")), enabled: false, model: { async infer() { called = true; return []; } } }, { sessionId: "s", text: "A substantive request that would otherwise trigger adaptive learning." }); expect(called).toBe(false); expect(result.triggered).toBe(false); });
 test("model failure is returned, not thrown", async () => { const result = await learnFromCompletedTurn({ home: mkdtempSync(join(tmpdir(), "taste-")), model: { async infer() { throw new Error("boom"); } } }, { sessionId: "s", text: "Please preserve the architecture and investigate the root cause before editing." }); expect(result.triggered).toBe(true); expect(result.error).toBe("boom"); });
 test("caller abort is propagated to the model", async () => { const controller = new AbortController(); let signal: AbortSignal | undefined; const promise = learnFromCompletedTurn({ home: mkdtempSync(join(tmpdir(), "taste-")), model: { async infer(input) { signal = input.signal; return await new Promise((_resolve, reject) => input.signal?.addEventListener("abort", () => reject(input.signal?.reason ?? new Error("aborted")), { once: true })); } } }, { sessionId: "s", text: "Please preserve this durable workflow preference while continuing the task.", signal: controller.signal }); controller.abort(new Error("caller stopped")); const result = await promise; expect(signal?.aborted).toBe(true); expect(result.triggered).toBe(true); expect(result.error).toBe("caller stopped"); });
 test("known credential shapes are redacted before live inference", async () => {
  const secret = `sk-${"z".repeat(28)}`;
  let seen = "";
  await learnFromCompletedTurn({
   home: mkdtempSync(join(tmpdir(), "taste-")),
   model: { async infer(input) { seen = input.text; return []; } },
  }, {
   sessionId: "s",
   text: `Use ${secret} only for this task, and keep future changes small and verified.`,
  });
  expect(seen).toContain("[redacted: secret]");
  expect(seen).not.toContain(secret);
 });
 test("generic credential assignments are omitted while useful live preference text remains", async () => {
  let seen = "";
  await learnFromCompletedTurn({
   home: mkdtempSync(join(tmpdir(), "taste-")),
   model: { async infer(input) { seen = input.text; return []; } },
  }, {
   sessionId: "s",
   text: "password=short-private\nKeep future changes small, reviewable, and verified before completion.",
  });
  expect(seen).not.toContain("short-private");
  expect(seen).toContain("Keep future changes small");
 });
 test("secret-only live text becomes a no-op without learner diagnostics", async () => {
  let called = false;
  const diagnostics = new AdaptiveDiagnostics();
  const result = await learnFromCompletedTurn({
   home: mkdtempSync(join(tmpdir(), "taste-")),
   diagnostics,
   model: { async infer() { called = true; return []; } },
  }, {
   sessionId: "s",
   text: "password=short-private-value-that-is-long-enough-to-pass-the-meaningful-turn-gate",
  });
  expect(called).toBe(false);
  expect(result.triggered).toBe(false);
  expect(diagnostics.snapshot()).toEqual([]);
 });
});
