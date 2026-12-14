import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importTaste } from "./portability.ts";

test("duplicate promoted imports do not inflate promoted count", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-import-promoted-count-"));
  const path = join(home, "promoted.json");
  writeFileSync(path, JSON.stringify({
    version: 1,
    kind: "svelka-taste",
    exportedAt: 1,
    items: [{
      ontology: "preference",
      topic: "verification",
      statement: "Verify completion claims.",
      promoted: true,
    }],
  }));

  const first = importTaste(path, { home });
  const second = importTaste(path, { home });

  expect(first.imported).toBe(1);
  expect(first.promoted).toBe(1);
  expect(second.imported).toBe(0);
  expect(second.duplicate).toBe(1);
  expect(second.promoted).toBe(0);
});
