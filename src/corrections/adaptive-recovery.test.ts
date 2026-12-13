import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveCursor } from "./adaptive-cursor.ts";
import { adaptiveLearningEnabled } from "./adaptive-settings.ts";

describe("adaptive state recovery", () => {
 test("corrupt cursor file fails open to no processed cursor", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-")); const dir = join(home, ".svelka", "corrections"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "adaptive-cursors.json"), "{broken");
  expect(adaptiveCursor("git_history", "project", home)).toBeUndefined();
 });
 test("corrupt settings file fails closed to disabled learning", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-")); const dir = join(home, ".svelka", "corrections"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "adaptive-settings.json"), "not-json");
  expect(adaptiveLearningEnabled(home)).toBe(false);
 });
});
