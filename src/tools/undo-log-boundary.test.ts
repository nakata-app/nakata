import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUndoLog } from "./undo-log.ts";

describe("undo log path boundaries", () => {
  test("hashes traversal-like session ids into the undo directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "svelka-undo-boundary-"));
    try {
      const target = join(cwd, "target.txt");
      const log = createUndoLog(cwd, "../../escape/session");
      log.record({ path: target, before: null, after: "new", tool: "Write" });

      const dir = join(cwd, ".svelka", "undo");
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^session-[a-f0-9]{64}\.jsonl$/);
      expect(log.list()).toHaveLength(1);
      expect(existsSync(join(cwd, "escape", "session.jsonl"))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("accepts only the .svelka -> sibling .nakata compatibility alias", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-undo-nakata-alias-"));
    try {
      mkdirSync(join(root, ".nakata"), { recursive: true });
      symlinkSync(".nakata", join(root, ".svelka"), "dir");
      const log = createUndoLog(root, "session-alias");
      log.record({ path: join(root, "target.txt"), before: null, after: "new", tool: "Write" });
      expect(log.size()).toBe(1);
      expect(existsSync(join(root, ".nakata", "undo", "session-alias.jsonl"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("still refuses a .svelka symlink to any non-sibling target", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-undo-bad-root-alias-"));
    const outside = mkdtempSync(join(tmpdir(), "svelka-undo-outside-root-"));
    try {
      symlinkSync(outside, join(root, ".svelka"), "dir");
      expect(() => createUndoLog(root, "session-bad-alias")).toThrow(/undo log refuses symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("refuses a symlinked undo directory without touching its target", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-undo-symlink-dir-"));
    const cwd = join(root, "repo");
    const outside = join(root, "outside");
    try {
      mkdirSync(join(cwd, ".svelka"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(cwd, ".svelka", "undo"), "dir");

      expect(() => createUndoLog(cwd, "session-1")).toThrow(/undo log refuses symlink/);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses a log-file symlink introduced after logger creation", () => {
    const root = mkdtempSync(join(tmpdir(), "svelka-undo-symlink-file-"));
    const cwd = join(root, "repo");
    const outside = join(root, "outside.jsonl");
    try {
      mkdirSync(cwd, { recursive: true });
      const log = createUndoLog(cwd, "session-2");
      const path = join(cwd, ".svelka", "undo", "session-2.jsonl");
      writeFileSync(outside, "sentinel\n", "utf8");
      symlinkSync(outside, path);

      expect(() => log.record({ path: join(cwd, "target.txt"), before: null, after: "new", tool: "Write" }))
        .toThrow(/undo log refuses symlink/);
      expect(readFileSync(outside, "utf8")).toBe("sentinel\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
