import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveCursor, compareAndSetAdaptiveCursor, setAdaptiveCursor } from "./adaptive-cursor.ts";

function deadOwner(): { pid: number; token: string } {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (typeof child.pid !== "number") throw new Error("failed to create dead cursor-lock owner");
  return { pid: child.pid, token: `dead-${child.pid}` };
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "taste-cursor-lock-"));
  const dir = join(home, ".svelka", "corrections");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "adaptive-cursors.json.lock");
  return {
    home,
    lock,
    recovery: `${lock}.recovery`,
    close: () => rmSync(home, { recursive: true, force: true }),
  };
}

describe("adaptive cursor lock ownership", () => {
  test("recovers a lock owned by an exited process", () => {
    const f = fixture();
    try {
      const owner = deadOwner();
      writeFileSync(f.lock, JSON.stringify(owner));

      setAdaptiveCursor("git_history", "project-a", "cursor-a", f.home);
      expect(adaptiveCursor("git_history", "project-a", f.home)).toBe("cursor-a");
    } finally {
      f.close();
    }
  });

  test("does not steal an old lock from a live owner", () => {
    const f = fixture();
    try {
      const owner = { pid: process.pid, token: "live-owner" };
      writeFileSync(f.lock, JSON.stringify(owner));
      const old = new Date(Date.now() - 60_000);
      utimesSync(f.lock, old, old);

      expect(() => setAdaptiveCursor("git_history", "project-b", "cursor-b", f.home)).toThrow(/cursor lock timeout/);
      expect(JSON.parse(readFileSync(f.lock, "utf8"))).toEqual(owner);
      expect(adaptiveCursor("git_history", "project-b", f.home)).toBeUndefined();
    } finally {
      try { unlinkSync(f.lock); } catch { /* already gone */ }
      f.close();
    }
  }, 5_000);

  test("an invalid pid cannot pin a stale cursor lock as a live process group", () => {
    const f = fixture();
    try {
      writeFileSync(f.lock, JSON.stringify({ pid: 0, token: "invalid-owner" }));
      const old = new Date(Date.now() - 60_000);
      utimesSync(f.lock, old, old);

      setAdaptiveCursor("git_history", "project-invalid-pid", "cursor", f.home);
      expect(adaptiveCursor("git_history", "project-invalid-pid", f.home)).toBe("cursor");
    } finally {
      f.close();
    }
  });

  test("a live recovery claim prevents a second stale cleaner from stealing the lock", () => {
    const f = fixture();
    try {
      writeFileSync(f.lock, JSON.stringify(deadOwner()));
      writeFileSync(f.recovery, JSON.stringify({ pid: process.pid, token: "live-recovery" }));

      expect(() => setAdaptiveCursor("git_history", "project-recovery-live", "cursor", f.home)).toThrow(/cursor lock timeout/);
      expect(JSON.parse(readFileSync(f.recovery, "utf8"))).toEqual({ pid: process.pid, token: "live-recovery" });
    } finally {
      f.close();
    }
  }, 5_000);

  test("cleans a dead recovery claim before recovering the stale main lock", () => {
    const f = fixture();
    try {
      writeFileSync(f.lock, JSON.stringify(deadOwner()));
      writeFileSync(f.recovery, JSON.stringify(deadOwner()));

      setAdaptiveCursor("git_history", "project-recovery-dead", "cursor", f.home);
      expect(adaptiveCursor("git_history", "project-recovery-dead", f.home)).toBe("cursor");
    } finally {
      f.close();
    }
  });

  test("compare-and-set never overwrites newer cursor progress", () => {
    const f = fixture();
    try {
      setAdaptiveCursor("historical_session", "session-discovery:project-c", "worker-a", f.home);
      expect(compareAndSetAdaptiveCursor(
        "historical_session",
        "session-discovery:project-c",
        "worker-a",
        "worker-b",
        f.home,
      )).toBe(true);
      expect(adaptiveCursor("historical_session", "session-discovery:project-c", f.home)).toBe("worker-b");

      // A stale worker still expecting worker-a must not roll back worker-b.
      expect(compareAndSetAdaptiveCursor(
        "historical_session",
        "session-discovery:project-c",
        "worker-a",
        "older-cursor",
        f.home,
      )).toBe(false);
      expect(adaptiveCursor("historical_session", "session-discovery:project-c", f.home)).toBe("worker-b");
    } finally {
      f.close();
    }
  });
});
