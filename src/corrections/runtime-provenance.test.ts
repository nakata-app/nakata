import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learnFromCompletedTurn } from "./adaptive-runtime.ts";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { learnFromSessions } from "./session-runtime.ts";
import { readCorrectionState } from "./store.ts";

function inferred(source: "live_conversation" | "git_history" | "historical_session" | "imported_session", scope: "personal" | "project" = "personal", projectId?: string) {
 return {
  statement: "Prefer small reviewable changes",
  category: "workflow",
  scope,
  confidence: 0.9,
  source,
  references: [{ source, ref: "evidence:1" }],
  supportingEvidence: ["small changes"],
  conflictingEvidence: [],
  ...(projectId ? { projectId } : {}),
  observedAt: 123,
  learnerVersion: "1",
  schemaVersion: 1,
 };
}

describe("adaptive runtime provenance", () => {
 test("project history calls model as git_history", async () => { const home = mkdtempSync(join(tmpdir(), "taste-")); let source = ""; await learnFromProjectHistory({ home, model: { async infer(i) { source = i.source; return []; } } }, { projectId: "p", sessionId: "s", commits: [{ sha: "a", subject: "x", files: ["a.ts"], diff: "+x" }] }); expect(source).toBe("git_history"); });
 test("imported sessions preserve imported_session", async () => { const home = mkdtempSync(join(tmpdir(), "taste-")); let source = ""; await learnFromSessions({ home, model: { async infer(i) { source = i.source; return []; } } }, { identity: "i", sessionId: "s", sessions: [{ id: "1", source: "imported_session", text: "A sufficiently meaningful historical preference statement." }] }); expect(source).toBe("imported_session"); });
 test("live learning drops a candidate that claims a different source", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-live-source-"));
  const result = await learnFromCompletedTurn({ home, model: { async infer() { return [inferred("git_history")]; } } }, { sessionId: "live-session", text: "Please keep future code changes small and reviewable whenever possible." });
  expect(result.candidates).toHaveLength(0);
  expect(result.observations).toHaveLength(0);
  expect(readCorrectionState({ home }).candidates).toHaveLength(0);
 });
 test("live learning rejects model-provided project identity without trusted runtime identity", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-live-project-"));
  const result = await learnFromCompletedTurn({ home, model: { async infer() { return [inferred("live_conversation", "project", "invented-project")]; } } }, { sessionId: "live-session", text: "Please keep project changes small and reviewable whenever possible." });
  expect(result.candidates).toHaveLength(0);
  expect(readCorrectionState({ home }).candidates).toHaveLength(0);
 });
 test("session learning overwrites model project identity with trusted runtime identity", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-session-project-"));
  const result = await learnFromSessions({ home, model: { async infer() { return [inferred("historical_session", "project", "invented-project")]; } } }, {
   identity: "history-project",
   sessionId: "learner-session",
   projectId: "trusted-project",
   sessions: [{ id: "history-1", source: "historical_session", text: "The user repeatedly asks for small reviewable project changes." }],
  });
  expect(result.processed).toBe(true);
  expect(result.candidates).toBe(1);
  const state = readCorrectionState({ home });
  expect(state.candidates[0]?.projectId).toBe("trusted-project");
  expect(state.candidates[0]?.projectId).not.toBe("invented-project");
 });
 test("session learning drops project-scoped inference when trusted project identity is absent", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-session-project-none-"));
  const result = await learnFromSessions({ home, model: { async infer() { return [inferred("imported_session", "project", "invented-project")]; } } }, {
   identity: "import-project",
   sessionId: "learner-session",
   sessions: [{ id: "import-1", source: "imported_session", text: "The imported user repeatedly asks for small project changes." }],
  });
  expect(result.processed).toBe(false);
   expect(result.error).toContain("without project context");
  expect(result.candidates).toBe(0);
  expect(readCorrectionState({ home }).candidates).toHaveLength(0);
 });
});
