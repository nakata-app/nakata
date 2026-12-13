import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { renderCorrectionPrompt } from "./prompt.ts";
import { readCorrectionState } from "./store.ts";
import { tasteReject } from "./taste-control.ts";
import type { CorrectionSource } from "./types.ts";

function home(): string { return mkdtempSync(join(tmpdir(), "taste-semantic-")); }

function observe(
  compiler: CorrectionCompiler,
  source: CorrectionSource,
  statement: string,
  sessionId: string,
  verified = source === "explicit_correction",
) {
  return compiler.observe({
    source,
    ontology: "preference",
    scope: "personal",
    topic: "verification workflow",
    statement,
    sessionId,
    verified,
    outcome: "accepted",
  });
}

describe("adaptive semantic smoke", () => {
  test("explicit correction promotes, retrieves, rejects, then disappears from retrieval", () => {
    const dir = home();
    const compiler = new CorrectionCompiler({ home: dir, now: () => 1_700_000_000_000 });
    const statement = "Verify completion claims with concrete evidence.";
    const result = observe(compiler, "explicit_correction", statement, "session-explicit");
    expect(result.candidate?.status).toBe("promoted");

    const beforeReject = renderCorrectionPrompt({ home: dir, query: "verify completion evidence" });
    expect(beforeReject).toContain(statement);

    tasteReject(result.candidate!.id, "user rejected this learned preference", { home: dir, now: () => 1_700_000_000_100 });
    expect(readCorrectionState({ home: dir }).candidates[0]?.status).toBe("rejected");
    const afterReject = renderCorrectionPrompt({ home: dir, query: "verify completion evidence" });
    expect(afterReject).not.toContain(statement);
  });

  test("live git history and import inference remain candidate-only", () => {
    const dir = home();
    const compiler = new CorrectionCompiler({ home: dir });
    const sources: CorrectionSource[] = ["adaptive_inference", "git_history", "historical_session", "imported_session"];
    for (const [index, source] of sources.entries()) {
      const result = observe(compiler, source, `Keep inferred preference ${index} reviewable and concise.`, `session-${index}`, false);
      expect(result.candidate?.status).toBe("candidate");
      expect(result.evidence.verified).toBe(false);
    }
    const state = readCorrectionState({ home: dir });
    expect(state.candidates).toHaveLength(sources.length);
    expect(state.candidates.every((candidate) => candidate.status === "candidate")).toBe(true);
    const prompt = renderCorrectionPrompt({ home: dir, query: "inferred preference reviewable concise" });
    for (let index = 0; index < sources.length; index++) expect(prompt).not.toContain(`Keep inferred preference ${index}`);
  });

  test("explicit confirmation promotes the same inferred candidate", () => {
    const dir = home();
    let now = 1_700_000_000_000;
    const compiler = new CorrectionCompiler({ home: dir, now: () => now++ });
    const statement = "Keep verification changes small and reviewable.";
    const inferred = observe(compiler, "historical_session", statement, "history-session", false);
    expect(inferred.candidate?.status).toBe("candidate");
    const inferredId = inferred.candidate!.id;

    const confirmed = observe(compiler, "explicit_correction", statement, "live-session", true);
    expect(confirmed.candidate?.id).toBe(inferredId);
    expect(confirmed.candidate?.status).toBe("promoted");
    expect(confirmed.candidate?.confidence).toBe(1);

    const prompt = renderCorrectionPrompt({ home: dir, query: "verification small reviewable" });
    expect(prompt).toContain(statement);
  });
});
