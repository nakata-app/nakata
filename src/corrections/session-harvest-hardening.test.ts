import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HARVEST_SESSION_LIMIT,
  harvestOffered,
  harvestSessions,
  lastScannedSessionCount,
  markHarvestOffered,
  recordScannedSessionCount,
  type HarvestDeps,
} from "./session-harvest.ts";

describe("session harvest hardening", () => {
  test("normal harvests are bounded while limit zero is an explicit uncapped escape hatch", () => {
    const seen: Array<{ limit: number | undefined; includeArchived: boolean | undefined; includeFirstUserLine: boolean | undefined }> = [];
    const deps: HarvestDeps = {
      listSessions: ((_cwd: string, _home?: string, options?: { limit?: number; includeArchived?: boolean; includeFirstUserLine?: boolean }) => {
        seen.push({
          limit: options?.limit,
          includeArchived: options?.includeArchived,
          includeFirstUserLine: options?.includeFirstUserLine,
        });
        return [];
      }) as HarvestDeps["listSessions"],
      readSession: (() => []) as unknown as HarvestDeps["readSession"],
      observeCorrectionPrompt: (() => undefined) as HarvestDeps["observeCorrectionPrompt"],
    };

    harvestSessions({ cwd: "/project" }, deps);
    harvestSessions({ cwd: "/project", limit: 0 }, deps);
    harvestSessions({ cwd: "/project", limit: 7.9 }, deps);
    harvestSessions({ cwd: "/project", limit: Number.POSITIVE_INFINITY }, deps);

    expect(seen).toEqual([
      { limit: HARVEST_SESSION_LIMIT, includeArchived: true, includeFirstUserLine: false },
      { limit: undefined, includeArchived: true, includeFirstUserLine: false },
      { limit: 7, includeArchived: true, includeFirstUserLine: false },
      { limit: HARVEST_SESSION_LIMIT, includeArchived: true, includeFirstUserLine: false },
    ]);
  });

  test("harvest markers never follow a symlinked corrections directory", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "taste-harvest-marker-"));
    const home = join(root, "home");
    const outside = join(root, "outside");
    mkdirSync(join(home, ".svelka"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(home, ".svelka", "corrections"), "dir");

    try {
      markHarvestOffered("project-a", home);
      recordScannedSessionCount("project-a", 42, home);
      expect(harvestOffered("project-a", home)).toBe(false);
      expect(lastScannedSessionCount("project-a", home)).toBe(0);
      expect(existsSync(join(outside, ".taste-offered-project-a"))).toBe(false);
      expect(existsSync(join(outside, ".taste-scanned-project-a"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });


  test("official .svelka compatibility alias resolves markers through canonical .nakata storage", () => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "taste-harvest-nakata-alias-"));
    const primary = join(home, ".nakata");
    mkdirSync(primary, { recursive: true });
    symlinkSync(".nakata", join(home, ".svelka"), "dir");

    try {
      markHarvestOffered("project-a", home);
      recordScannedSessionCount("project-a", 42, home);
      expect(harvestOffered("project-a", home)).toBe(true);
      expect(lastScannedSessionCount("project-a", home)).toBe(42);
      expect(existsSync(join(primary, "corrections"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("lossy legacy project-key collisions do not cross-contaminate new markers", () => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "taste-harvest-collision-"));
    // Both keys collapsed to the same legacy marker key: "clientab".
    const firstProject = "/client/ab";
    const secondProject = "/client/a/b";
    try {
      recordScannedSessionCount(firstProject, 17, home);
      markHarvestOffered(firstProject, home);

      expect(lastScannedSessionCount(firstProject, home)).toBe(17);
      expect(harvestOffered(firstProject, home)).toBe(true);
      expect(lastScannedSessionCount(secondProject, home)).toBe(0);
      expect(harvestOffered(secondProject, home)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
