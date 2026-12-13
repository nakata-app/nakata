import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readCorrectionState } from "./store.ts";

describe("taste migration compatibility", () => {
  test("loads a serialized legacy v3 state without adaptive metadata", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-v3-"));
    const target = join(home, ".svelka", "corrections", "state.json");
    mkdirSync(dirname(target), { recursive: true });
    const fixture = fileURLToPath(new URL("./fixtures/legacy-v3-state.json", import.meta.url));
    writeFileSync(target, readFileSync(fixture, "utf8"));

    const state = readCorrectionState({ home });
    expect(state.version).toBe(3);
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.id).toBe("legacy-personal");
    expect(state.candidates[0]?.status).toBe("promoted");
    expect(state.candidates[0]?.lastObservedAt).toBeUndefined();
    expect(state.candidates[0]?.reinforcementCount).toBeUndefined();
    expect(state.candidates[0]?.contradictionCount).toBeUndefined();
  });
});
