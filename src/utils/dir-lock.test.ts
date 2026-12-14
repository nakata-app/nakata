import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirLock } from "./dir-lock.ts";

function deadOwner(): { pid: number; token: string } {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (typeof child.pid !== "number") throw new Error("failed to create dead lock owner");
  return { pid: child.pid, token: `dead-${child.pid}` };
}

function writeOwnedLock(lock: string, owner: { pid: number; token: string }): void {
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify(owner));
}

describe("dir-lock stale recovery claim", () => {
  test("a live recovery claim prevents another stale cleaner from stealing the lock", () => {
    const root = mkdtempSync(join(tmpdir(), "dir-lock-recovery-live-"));
    const lock = join(root, "state.lock");
    writeOwnedLock(lock, deadOwner());
    writeFileSync(join(lock, ".recovery.json"), JSON.stringify({ pid: process.pid, token: "live-recovery" }));
    try {
      expect(() => withDirLock(lock, () => undefined, 50)).toThrow(/dir-lock timeout/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a dead recovery claim is cleaned before the stale main lock is recovered", () => {
    const root = mkdtempSync(join(tmpdir(), "dir-lock-recovery-dead-"));
    const lock = join(root, "state.lock");
    writeOwnedLock(lock, deadOwner());
    writeFileSync(join(lock, ".recovery.json"), JSON.stringify(deadOwner()));
    let entered = false;
    try {
      withDirLock(lock, () => { entered = true; }, 500);
      expect(entered).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an invalid pid cannot pin a stale lock as a live process group", () => {
    const root = mkdtempSync(join(tmpdir(), "dir-lock-invalid-pid-"));
    const lock = join(root, "state.lock");
    writeOwnedLock(lock, { pid: 0, token: "invalid-owner" });
    const stale = new Date(Date.now() - 10_000);
    utimesSync(lock, stale, stale);
    let entered = false;
    try {
      withDirLock(lock, () => { entered = true; }, 500);
      expect(entered).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a symlinked lock directory is rejected without touching its target", () => {
    const root = mkdtempSync(join(tmpdir(), "dir-lock-symlink-"));
    const outside = join(root, "outside");
    const lock = join(root, "state.lock");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, lock, "dir");
    let entered = false;
    try {
      expect(() => withDirLock(lock, () => { entered = true; }, 50)).toThrow(/dir-lock refuses symlink/);
      expect(entered).toBe(false);
      expect(existsSync(join(outside, "owner.json"))).toBe(false);
      expect(existsSync(join(outside, ".recovery.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
