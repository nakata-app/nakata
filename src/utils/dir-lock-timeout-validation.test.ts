import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirLock } from "./dir-lock.ts";

describe("dir-lock timeout validation", () => {
  for (const timeout of [Number.NaN, Number.POSITIVE_INFINITY, -1, Number.MAX_SAFE_INTEGER + 1]) {
    test(`rejects invalid timeout ${String(timeout)}`, () => {
      const home = mkdtempSync(join(tmpdir(), "dir-lock-timeout-validation-"));
      let called = false;
      try {
        expect(() => withDirLock(join(home, "lock"), () => { called = true; }, timeout))
          .toThrow("dir-lock timeout must be a non-negative safe integer");
        expect(called).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }

  test("accepts zero timeout when the lock is immediately available", () => {
    const home = mkdtempSync(join(tmpdir(), "dir-lock-zero-timeout-"));
    try {
      expect(withDirLock(join(home, "lock"), () => "acquired", 0)).toBe("acquired");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
