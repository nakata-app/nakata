import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { renderCorrectionPrompt } from "./prompt.ts";
import { readCorrectionState } from "./store.ts";

describe("cross-project taste isolation", () => {
  test("project preferences never retrieve in another project while personal preferences remain shared", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-isolation-"));
    const compiler = new CorrectionCompiler({ home });
    compiler.observe({
      sessionId: "session-a",
      projectId: "project-a",
      source: "explicit_correction",
      ontology: "preference",
      scope: "project",
      topic: "architecture",
      statement: "Use AlphaAdapter for repository boundaries.",
      verified: true,
      outcome: "accepted",
    });
    compiler.observe({
      sessionId: "session-b",
      projectId: "project-b",
      source: "explicit_correction",
      ontology: "preference",
      scope: "project",
      topic: "architecture",
      statement: "Use BetaGateway for repository boundaries.",
      verified: true,
      outcome: "accepted",
    });
    compiler.observe({
      sessionId: "session-personal",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "verification",
      statement: "Keep verification evidence concise.",
      verified: true,
      outcome: "accepted",
    });

    const projectA = renderCorrectionPrompt({ home, projectId: "project-a", query: "architecture repository verification" });
    expect(projectA).toContain("Use AlphaAdapter for repository boundaries.");
    expect(projectA).not.toContain("Use BetaGateway for repository boundaries.");
    expect(projectA).toContain("Keep verification evidence concise.");

    const projectB = renderCorrectionPrompt({ home, projectId: "project-b", query: "architecture repository verification" });
    expect(projectB).toContain("Use BetaGateway for repository boundaries.");
    expect(projectB).not.toContain("Use AlphaAdapter for repository boundaries.");
    expect(projectB).toContain("Keep verification evidence concise.");

    const unrelated = renderCorrectionPrompt({ home, projectId: "project-c", query: "architecture repository verification" });
    expect(unrelated).not.toContain("Use AlphaAdapter for repository boundaries.");
    expect(unrelated).not.toContain("Use BetaGateway for repository boundaries.");
    expect(unrelated).toContain("Keep verification evidence concise.");
  });

  test("same project-scoped statement in two projects produces distinct candidates", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-key-"));
    const compiler = new CorrectionCompiler({ home });
    const base = {
      source: "git_history" as const,
      ontology: "preference" as const,
      scope: "project" as const,
      topic: "workflow",
      statement: "Prefer small reviewable repository changes.",
      verified: false,
      outcome: "accepted" as const,
    };
    const a = compiler.observe({ ...base, sessionId: "history-a", projectId: "project-a" });
    const b = compiler.observe({ ...base, sessionId: "history-b", projectId: "project-b" });
    expect(a.candidate?.id).not.toBe(b.candidate?.id);
    const state = readCorrectionState({ home });
    expect(state.candidates).toHaveLength(2);
    expect(state.candidates.every((candidate) => candidate.status === "candidate")).toBe(true);
  });
});
