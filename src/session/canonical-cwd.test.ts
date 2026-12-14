import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDir } from "./jsonl-store.ts";

test("projectDir canonicalizes a symlinked cwd to one session identity", () => {
  const root = mkdtempSync(join(tmpdir(), "session-canonical-cwd-"));
  const home = join(root, "home");
  const real = join(root, "real-project");
  const alias = join(root, "alias-project");
  try {
    mkdirSync(home);
    mkdirSync(real);
    symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
    expect(projectDir(alias, home)).toBe(projectDir(real, home));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
