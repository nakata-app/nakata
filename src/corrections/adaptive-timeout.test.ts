import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learnFromCompletedTurn } from "./adaptive-runtime.ts";

describe("adaptive timeout", () => {
  test("timeout aborts learner without throwing into primary work", async () => {
    let aborted = false;
    const result = await learnFromCompletedTurn(
      {
        home: mkdtempSync(join(tmpdir(), "taste-")),
        timeoutMs: 250,
        model: {
          infer: ({ signal }) => new Promise((resolve) => {
            signal?.addEventListener("abort", () => { aborted = true; resolve([]); }, { once: true });
          }),
        },
      },
      { sessionId: "s", text: "Please preserve existing architecture and verify changes before claiming completion." },
    );
    expect(aborted).toBe(true);
    expect(result.triggered).toBe(true);
    expect(result.observations).toEqual([]);
  });

  test("timeout completes even when provider ignores AbortSignal", async () => {
    const result = await learnFromCompletedTurn(
      {
        home: mkdtempSync(join(tmpdir(), "taste-ignore-abort-")),
        timeoutMs: 250,
        model: { infer: async () => new Promise<never>(() => {}) },
      },
      { sessionId: "s", text: "Please preserve existing architecture and verify changes before claiming completion." },
    );
    expect(result.triggered).toBe(true);
    expect(result.candidates).toEqual([]);
    expect(result.observations).toEqual([]);
    expect(result.error).toContain("timeout");
  });
});
