import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { renderCorrectionPrompt } from "./prompt.ts";

describe("taste retrieval scope precedence", () => {
  test("project rules cannot be evicted by more relevant personal rules at the limit", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-precedence-"));
    const compiler = new CorrectionCompiler({ home, now: () => 1_000 });
    compiler.observe({
      sessionId: "project-session",
      projectId: "project-a",
      source: "explicit_correction",
      ontology: "preference",
      scope: "project",
      topic: "architecture",
      statement: "Keep this repository boundary explicit",
      verified: true,
      outcome: "accepted",
    });
    compiler.observe({
      sessionId: "personal-session",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "verification tests completion",
      statement: "Verify tests before every completion statement",
      verified: true,
      outcome: "accepted",
    });

    const prompt = renderCorrectionPrompt({
      home,
      projectId: "project-a",
      query: "verification tests completion",
      limit: 1,
      now: () => 1_000,
    });
    expect(prompt).toContain("Keep this repository boundary explicit");
    expect(prompt).not.toContain("Verify tests before every completion statement");
  });

  test("non-finite limits fall back to the normal learned-rule budget", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-limit-finite-"));
    const compiler = new CorrectionCompiler({ home });
    compiler.observe({
      sessionId: "s",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "verification",
      statement: "Keep verification concise",
      verified: true,
      outcome: "accepted",
    });
    expect(renderCorrectionPrompt({ home, limit: Number.NaN })).toContain("Keep verification concise");
    expect(renderCorrectionPrompt({ home, limit: Number.POSITIVE_INFINITY })).toContain("Keep verification concise");
  });
});
