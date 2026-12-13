import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importTaste } from "./portability.ts";
import { correctionStoreDir } from "./store.ts";

test("taste import propagates store corruption instead of counting it as an invalid item", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-portability-store-failure-"));
  const tastePath = join(home, "taste.json");
  const storeDir = correctionStoreDir(home);
  try {
    mkdirSync(storeDir, { recursive: true });
    // A directory at the authoritative log path is an operational store failure,
    // not a malformed portability item.
    mkdirSync(join(storeDir, "evidence.jsonl"));
    writeFileSync(tastePath, `${JSON.stringify({
      version: 1,
      kind: "svelka-taste",
      exportedAt: 1_700_000_000_000,
      items: [{
        ontology: "preference",
        topic: "verification",
        statement: "Prefer bounded retries and explicit verification.",
        promoted: true,
      }],
    })}\n`);

    expect(() => importTaste(tastePath, { home })).toThrow();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
