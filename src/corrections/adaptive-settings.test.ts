import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveCursor, setAdaptiveCursor } from "./adaptive-cursor.ts";
import { adaptiveLearningEnabled, setAdaptiveLearningEnabled } from "./adaptive-settings.ts";

describe("adaptive settings", () => {
  test("defaults on and persists off/on", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-"));
    expect(adaptiveLearningEnabled(home)).toBe(true);
    setAdaptiveLearningEnabled(false, home);
    expect(adaptiveLearningEnabled(home)).toBe(false);
    setAdaptiveLearningEnabled(true, home);
    expect(adaptiveLearningEnabled(home)).toBe(true);
  });

  test("existing corrupt invalid or oversized settings fail closed", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-settings-corrupt-"));
    const dir = join(home, ".svelka", "corrections");
    const path = join(dir, "adaptive-settings.json");
    mkdirSync(dir, { recursive: true });

    writeFileSync(path, "{not-json");
    expect(adaptiveLearningEnabled(home)).toBe(false);

    writeFileSync(path, JSON.stringify({ version: 1 }));
    expect(adaptiveLearningEnabled(home)).toBe(false);

    writeFileSync(path, JSON.stringify({ version: 2, enabled: true }));
    expect(adaptiveLearningEnabled(home)).toBe(false);

    writeFileSync(path, `${JSON.stringify({ version: 1, enabled: true })}${" ".repeat(5_000)}`);
    expect(adaptiveLearningEnabled(home)).toBe(false);
  });

  test("malformed cursor schema recovers to a writable object state", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-cursor-corrupt-"));
    const dir = join(home, ".svelka", "corrections");
    const path = join(dir, "adaptive-cursors.json");
    mkdirSync(dir, { recursive: true });

    writeFileSync(path, JSON.stringify({ version: 1, cursors: [] }));
    expect(adaptiveCursor("git_history", "project-a", home)).toBeUndefined();

    setAdaptiveCursor("git_history", "project-a", "cursor-1", home);
    expect(adaptiveCursor("git_history", "project-a", home)).toBe("cursor-1");
    const persisted = JSON.parse(readFileSync(path, "utf8")) as { cursors: unknown };
    expect(Array.isArray(persisted.cursors)).toBe(false);

    writeFileSync(path, JSON.stringify({ version: 1, cursors: { bad: 42 } }));
    expect(adaptiveCursor("git_history", "project-a", home)).toBeUndefined();
    setAdaptiveCursor("git_history", "project-a", "cursor-2", home);
    expect(adaptiveCursor("git_history", "project-a", home)).toBe("cursor-2");
  });

  test("implicit adaptive settings and cursors share SVELKA_RUNTIME_HOME", () => {
    const runtimeHome = mkdtempSync(join(tmpdir(), "taste-runtime-home-"));
    const previous = process.env.SVELKA_RUNTIME_HOME;
    const previousNakata = process.env.NAKATA_RUNTIME_HOME;
    process.env.SVELKA_RUNTIME_HOME = runtimeHome;
    // nakataEnv() prefers NAKATA_*; an ambient NAKATA_RUNTIME_HOME would
    // shadow the temp home and hit the operator's real settings.
    process.env.NAKATA_RUNTIME_HOME = runtimeHome;
    try {
      setAdaptiveLearningEnabled(false);
      setAdaptiveCursor("git_history", "runtime-project", "cursor-1");

      expect(adaptiveLearningEnabled()).toBe(false);
      expect(adaptiveCursor("git_history", "runtime-project")).toBe("cursor-1");
      expect(existsSync(join(runtimeHome, ".svelka", "corrections", "adaptive-settings.json"))).toBe(true);
      expect(existsSync(join(runtimeHome, ".svelka", "corrections", "adaptive-cursors.json"))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SVELKA_RUNTIME_HOME;
      else process.env.SVELKA_RUNTIME_HOME = previous;
      if (previousNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
      else process.env.NAKATA_RUNTIME_HOME = previousNakata;
    }
  });
});
