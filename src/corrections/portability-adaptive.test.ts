import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { exportTaste, importTaste, type TasteFile } from "./portability.ts";
import { readCorrectionEvidence, readCorrectionState } from "./store.ts";

describe("adaptive taste portability", () => {
  test("inference-only candidates remain unverified candidates after export/import", () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-export-source-"));
    new CorrectionCompiler({ home: sourceHome }).observe({
      sessionId: "history-1",
      source: "historical_session",
      ontology: "preference",
      scope: "personal",
      topic: "verification",
      statement: "verify changes before completion claims",
      verified: false,
      outcome: "accepted",
    });

    const path = join(sourceHome, "taste.json");
    expect(exportTaste(path, { home: sourceHome }).exported).toBe(1);
    const file = JSON.parse(readFileSync(path, "utf8")) as TasteFile;
    expect(file.version).toBe(1);
    expect(file.items[0]?.promoted).toBe(false);
    expect(file.items[0]?.inferred).toBe(true);

    const targetHome = mkdtempSync(join(tmpdir(), "taste-export-target-"));
    const imported = importTaste(path, { home: targetHome });
    expect(imported.imported).toBe(1);
    expect(imported.promoted).toBe(0);

    const state = readCorrectionState({ home: targetHome });
    expect(state.candidates[0]?.status).toBe("candidate");
    const evidence = readCorrectionEvidence({ home: targetHome });
    expect(evidence[0]?.source).toBe("adaptive_inference");
    expect(evidence[0]?.verified).toBe(false);
  });

  test("model-reported candidates cannot gain verification through export/import", () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-export-model-report-source-"));
    new CorrectionCompiler({ home: sourceHome }).observe({
      sessionId: "model-report-1",
      source: "model_reported",
      ontology: "preference",
      scope: "personal",
      topic: "workflow",
      statement: "Prefer small reviewable changes.",
      verified: true,
      outcome: "accepted",
    });

    const path = join(sourceHome, "taste.json");
    expect(exportTaste(path, { home: sourceHome }).exported).toBe(1);
    const file = JSON.parse(readFileSync(path, "utf8")) as TasteFile;
    expect(file.items[0]?.promoted).toBe(false);
    expect(file.items[0]?.inferred).toBe(true);

    const targetHome = mkdtempSync(join(tmpdir(), "taste-export-model-report-target-"));
    const imported = importTaste(path, { home: targetHome });
    expect(imported.imported).toBe(1);
    expect(imported.promoted).toBe(0);
    expect(readCorrectionState({ home: targetHome }).candidates[0]?.status).toBe("candidate");

    const evidence = readCorrectionEvidence({ home: targetHome });
    expect(evidence[0]?.source).toBe("adaptive_inference");
    expect(evidence[0]?.verified).toBe(false);
  });

  test("legacy v1 items without inferred metadata remain import-compatible", () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-export-legacy-"));
    const path = join(sourceHome, "legacy-taste.json");
    writeFileSync(path, JSON.stringify({
      version: 1,
      kind: "svelka-taste",
      exportedAt: 1,
      items: [
        { ontology: "preference", topic: "workflow", statement: "Prefer reviewable changes.", promoted: false },
        { ontology: "preference", topic: "verification", statement: "Verify completion claims.", promoted: true },
      ],
    }));

    const targetHome = mkdtempSync(join(tmpdir(), "taste-export-legacy-target-"));
    const result = importTaste(path, { home: targetHome });
    expect(result.imported).toBe(2);
    expect(result.promoted).toBe(1);

    const evidence = readCorrectionEvidence({ home: targetHome });
    expect(evidence.find((item) => item.statement === "Prefer reviewable changes.")?.source).toBe("verified_behavior");
    expect(evidence.find((item) => item.statement === "Prefer reviewable changes.")?.verified).toBe(true);
    expect(evidence.find((item) => item.statement === "Verify completion claims.")?.source).toBe("explicit_correction");
    expect(readCorrectionState({ home: targetHome }).candidates.find((item) => item.statement === "Verify completion claims.")?.status).toBe("promoted");
  });

  test("promoted plus inferred metadata is rejected instead of self-promoting", () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-export-invalid-"));
    const path = join(sourceHome, "invalid-taste.json");
    writeFileSync(path, JSON.stringify({
      version: 1,
      kind: "svelka-taste",
      exportedAt: 1,
      items: [{ ontology: "preference", topic: "workflow", statement: "Never self promote inference.", promoted: true, inferred: true }],
    }));
    const targetHome = mkdtempSync(join(tmpdir(), "taste-export-invalid-target-"));
    const result = importTaste(path, { home: targetHome });
    expect(result.imported).toBe(0);
    expect(result.promoted).toBe(0);
    expect(result.skippedInvalid).toBe(1);
    expect(readCorrectionState({ home: targetHome }).candidates).toHaveLength(0);
  });

  test("repackaging the same candidate cannot manufacture a verified-session quorum", () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-export-repackage-"));
    const firstPath = join(sourceHome, "first.json");
    const secondPath = join(sourceHome, "second.json");
    writeFileSync(firstPath, JSON.stringify({
      version: 1,
      kind: "svelka-taste",
      exportedAt: 1,
      items: [{ ontology: "preference", topic: "Workflow", statement: "Prefer reviewable changes.", promoted: false }],
    }));
    writeFileSync(secondPath, JSON.stringify({
      kind: "svelka-taste",
      items: [{ statement: "prefer reviewable changes", promoted: false, topic: "workflow", ontology: "preference" }],
      exportedAt: 2,
      version: 1,
    }, null, 2));

    const targetHome = mkdtempSync(join(tmpdir(), "taste-export-repackage-target-"));
    const first = importTaste(firstPath, { home: targetHome });
    const second = importTaste(secondPath, { home: targetHome });

    expect(first.imported).toBe(1);
    expect(second.imported).toBe(0);
    expect(second.duplicate).toBe(1);
    const state = readCorrectionState({ home: targetHome });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.status).toBe("candidate");
    expect(readCorrectionEvidence({ home: targetHome })).toHaveLength(1);
  });

  test("rejects oversized taste files before JSON parsing", () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-export-oversized-"));
    const path = join(sourceHome, "oversized.json");
    writeFileSync(path, " ".repeat(4 * 1024 * 1024 + 1));
    const targetHome = mkdtempSync(join(tmpdir(), "taste-export-oversized-target-"));
    expect(() => importTaste(path, { home: targetHome })).toThrow("taste file is too large");
    expect(readCorrectionState({ home: targetHome }).candidates).toHaveLength(0);
  });

  test("atomic export replaces a symlink entry instead of overwriting its target", () => {
    const sourceHome = mkdtempSync(join(tmpdir(), "taste-export-symlink-"));
    new CorrectionCompiler({ home: sourceHome }).observe({
      sessionId: "s1",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "verification",
      statement: "Verify before completion claims.",
      verified: true,
      outcome: "accepted",
    });
    const outside = join(sourceHome, "outside.txt");
    const target = join(sourceHome, "taste.json");
    writeFileSync(outside, "sentinel");
    symlinkSync(outside, target);

    exportTaste(target, { home: sourceHome });

    expect(readFileSync(outside, "utf8")).toBe("sentinel");
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(existsSync(target)).toBe(true);
    expect((JSON.parse(readFileSync(target, "utf8")) as TasteFile).kind).toBe("svelka-taste");
  });
});
