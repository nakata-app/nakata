import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { exportTaste } from "./portability.ts";

test("export never replaces a prior file with an import-rejected item count", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-export-roundtrip-bound-"));
  const compiler = new CorrectionCompiler({ home });
  for (let index = 0; index <= 500; index += 1) {
    compiler.observe({
      sessionId: "roundtrip-bound",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "workflow",
      statement: `Prefer deterministic review pattern ${index}.`,
      verified: true,
      outcome: "accepted",
    });
  }

  const path = join(home, "taste.json");
  writeFileSync(path, "previous-valid-export");
  expect(() => exportTaste(path, { home })).toThrow("taste export has too many items");
  expect(readFileSync(path, "utf8")).toBe("previous-valid-export");
}, 90_000);
