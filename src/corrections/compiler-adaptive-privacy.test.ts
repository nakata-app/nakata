import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler, CorrectionInputError, preferenceTextIsSafe } from "./compiler.ts";
import { readCorrectionState } from "./store.ts";

describe("correction compiler adaptive privacy", () => {
  test("generic credential assignments are not safe preference text", () => {
    expect(preferenceTextIsSafe("password=short-private-value")).toBe(false);
    expect(preferenceTextIsSafe("api_key: custom-token-without-provider-prefix")).toBe(false);
    expect(preferenceTextIsSafe("api_token=short-private-value")).toBe(false);
    expect(preferenceTextIsSafe("token=short-private-value")).toBe(false);
    expect(preferenceTextIsSafe("secret: opaque-private-value")).toBe(false);
    expect(preferenceTextIsSafe("credential is local-only-value")).toBe(false);
    expect(preferenceTextIsSafe("Keep verification concise and deterministic.")).toBe(true);
  });

  test("malformed learner output cannot persist a short generic secret", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-compiler-secret-"));
    const compiler = new CorrectionCompiler({ home });
    for (const statement of [
      "password=short-private-value",
      "token=short-private-value",
      "secret=opaque-private-value",
      "credential is local-only-value",
    ]) {
      expect(() => compiler.observe({
        sessionId: "adaptive-session",
        source: "adaptive_inference",
        ontology: "preference",
        scope: "personal",
        topic: "workflow",
        statement,
        verified: false,
        outcome: "accepted",
      })).toThrow(CorrectionInputError);
    }
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);
  });
});
