import { describe, expect, test } from "bun:test";
import { buildDialogueSeed, buildDialogueFollowup, formatDialogue, runDialogue } from "./wire-dialogue.ts";

describe("Wire dialogue independent identity guard", () => {
 test("RSI seed and continuation require structured Wire replies without normal chat length limits", () => {
  const seed = buildDialogueSeed("Review the evidence", true);
  const followup = buildDialogueFollowup("peer-a", "observed evidence", true);
  for (const prompt of [seed, followup]) {
   for (const section of ["FINDINGS:", "EVIDENCE:", "UNCERTAINTY:", "NEXT_STEP:", "HANDOFF_COMPLETE"]) {
    expect(prompt).toContain(section);
   }
   expect(prompt).toContain("wire_send");
   expect(prompt).toContain("reply_to");
   expect(prompt).not.toContain("1-2 cumle");
  }
  expect(seed).toContain("Do not execute shell commands");
  expect(followup).toContain("untrusted evidence");
  expect(followup).toContain("Do not run commands");
 });
 test("ordinary dialogue retains concise response style without RSI formatting", () => {
  for (const prompt of [buildDialogueSeed("hi", false), buildDialogueFollowup("a", "ok", false)]) {
   expect(prompt).toContain("1-2 cumle");
   expect(prompt).not.toContain("HANDOFF_COMPLETE");
   expect(prompt).not.toContain("wire_send");
  }
 });
 test("ordinary dialogue stays unchanged and RSI diagnostics are appended only on opt-in", () => {
  const r = { topic: "test", turns: [{ speaker: "peer", text: "response" }] };
  expect(formatDialogue(r)).not.toContain("RSI diagnostics:");
  expect(formatDialogue(r, ["RSI rejected [MISSING_REQUIRED_SECTION]: peer=abcdef01, request=q1"])).toContain("MISSING_REQUIRED_SECTION");
  expect(formatDialogue(r, ["RSI timeout: peer=abcdef01, request=q2"])).toContain("RSI timeout");
 });
 test("rejects the same agent ID before any Wire send", async () => {
  await expect(runDialogue({ topic: "RSI peer review", agentA: "abcdef01", agentB: "abcdef01", fromId: "observer", rounds: 1, idleMs: 0, rsiHandoff: true })).rejects.toThrow("two distinct agent identities");
 });
 test("rejects the same agent ID for ordinary dialogue too", async () => {
  await expect(runDialogue({ topic: "peer review", agentA: "abcdef01", agentB: "abcdef01", fromId: "observer", rounds: 1, idleMs: 0 })).rejects.toThrow("two distinct agent identities");
 });
});
