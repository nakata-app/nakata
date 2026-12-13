import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveCursor, setAdaptiveCursor } from "./adaptive-cursor.ts";
import { adaptiveLearningEnabled, setAdaptiveLearningEnabled } from "./adaptive-settings.ts";

describe("adaptive metadata path safety", () => {
  test("refuses a symlinked corrections metadata directory", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "taste-metadata-path-"));
    const home = join(root, "home");
    const outside = join(root, "outside");
    mkdirSync(join(home, ".svelka"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(home, ".svelka", "corrections"), "dir");

    try {
      // Settings are fail-closed on read: a redirected/missing opt-out can never
      // silently re-enable background provider calls.
      expect(adaptiveLearningEnabled(home)).toBe(false);
      expect(() => setAdaptiveLearningEnabled(true, home)).toThrow(/refuses symlink/);

      // Cursor reads/writes stop learning instead of following the redirect and
      // replaying or checkpointing evidence outside the selected runtime home.
      expect(() => adaptiveCursor("git_history", "project-a", home)).toThrow(/refuses symlink/);
      expect(() => setAdaptiveCursor("git_history", "project-a", "cursor-1", home)).toThrow(/refuses symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses a symlinked ancestor above the selected runtime home", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "taste-metadata-parent-"));
    const realParent = join(root, "real-parent");
    const linkedParent = join(root, "linked-parent");
    const home = join(linkedParent, "profile-home");
    mkdirSync(join(realParent, "profile-home"), { recursive: true });
    symlinkSync(realParent, linkedParent, "dir");

    try {
      expect(adaptiveLearningEnabled(home)).toBe(false);
      expect(() => setAdaptiveLearningEnabled(true, home)).toThrow(/refuses symlink/);
      expect(() => adaptiveCursor("historical_session", "session-a", home)).toThrow(/refuses symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
