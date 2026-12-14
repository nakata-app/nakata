import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { correctionStateHash, GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir } from "./store.ts";
import { renderTasteReport } from "./taste-report.ts";
import type { CorrectionCandidate, CorrectionState } from "./types.ts";

describe("taste report privacy", () => {
  test("does not expose project identifiers", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-report-"));
    const projectId = "private-client-project-123";
    const compiler = new CorrectionCompiler({ home });
    compiler.observe({
      sessionId: "session-1",
      projectId,
      source: "explicit_correction",
      ontology: "preference",
      scope: "project",
      topic: "editing style",
      statement: "Prefer small, reviewable diffs.",
      verified: true,
      outcome: "accepted",
    });

    const report = renderTasteReport({ home });
    expect(report).not.toContain(projectId);
    expect(report).not.toContain("private-client-project");
    expect(report).toContain("project");
  });

  test("compiler rejects cwd-like project identifiers before reporting", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-report-"));
    const compiler = new CorrectionCompiler({ home });
    expect(() => compiler.observe({
      sessionId: "session-1",
      projectId: "/Users/private-name/company/secret-project",
      source: "explicit_correction",
      ontology: "preference",
      scope: "project",
      topic: "editing style",
      statement: "Prefer small, reviewable diffs.",
      verified: true,
      outcome: "accepted",
    })).toThrow();
  });

  test("unsafe evidence-less legacy statements are hidden at inspect time", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-report-legacy-"));
    const dir = correctionStoreDir(home);
    mkdirSync(dir, { recursive: true });
    const state: CorrectionState = {
      version: 3,
      lastEventOffset: 0,
      eventCount: 0,
      lastEventHash: GENESIS_EVENT_HASH,
      stateHash: "",
      candidates: [{
        id: "legacy-private",
        ontology: "preference",
        scope: "personal",
        status: "promoted",
        confidence: 1,
        evidenceIds: [],
        sessionIds: [],
        projectIds: [],
        createdAt: 1,
        updatedAt: 1,
        topic: "legacy",
        statement: "Use /Users/private-name/company/secret-project/config.json for every task",
      }],
      candidateIndex: { "legacy-private": 0 },
      evidenceIndex: {},
      aggregates: [],
    };
    state.stateHash = correctionStateHash(state);
    writeFileSync(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);

    const report = renderTasteReport({ home });
    expect(report).toContain("(private preference hidden)");
    expect(report).not.toContain("/Users/private-name");
    expect(report).not.toContain("secret-project/config.json");
  });

  test("inspect bounds large legacy states and normalizes multiline statements", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-report-bounded-"));
    const dir = correctionStoreDir(home);
    mkdirSync(dir, { recursive: true });
    const candidates: CorrectionCandidate[] = Array.from({ length: 101 }, (_, index) => ({
      id: `legacy-${String(index).padStart(3, "0")}`,
      ontology: "preference",
      scope: "personal",
      status: "candidate",
      confidence: 0.5,
      evidenceIds: [],
      sessionIds: [],
      projectIds: [],
      createdAt: index + 1,
      updatedAt: index + 1,
      topic: "legacy",
      statement: index === 100 ? "line one\n- forged report row" : `legacy preference ${index}`,
    }));
    const state: CorrectionState = {
      version: 3,
      lastEventOffset: 0,
      eventCount: 0,
      lastEventHash: GENESIS_EVENT_HASH,
      stateHash: "",
      candidates,
      candidateIndex: Object.fromEntries(candidates.map((candidate, index) => [candidate.id, index])),
      evidenceIndex: {},
      aggregates: [],
    };
    state.stateHash = correctionStateHash(state);
    writeFileSync(join(dir, "state.json"), `${JSON.stringify(state)}\n`);

    const report = renderTasteReport({ home });
    expect(report).toContain("1 more candidate item(s) omitted");
    expect(report).toContain("line one - forged report row");
    expect(report).not.toContain("line one\n- forged report row");
  });
});
