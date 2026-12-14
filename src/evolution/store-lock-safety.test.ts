import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEpisodeOutcome, evolutionStorePaths } from "./store.ts";
import type { EpisodeOutcome } from "./types.ts";

test("evolution store refuses a stale symlinked lock instead of recovering through it", () => {
  const home = mkdtempSync(join(tmpdir(), "evolution-lock-symlink-"));
  const paths = evolutionStorePaths(home);
  const outside = join(home, "outside-lock-target");
  mkdirSync(paths.dir, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const stale = new Date(Date.now() - 10_000);
  utimesSync(outside, stale, stale);
  symlinkSync(outside, paths.lock, "dir");

  const episode = { episodeId: "lock-safety-episode" } as unknown as EpisodeOutcome;
  try {
    expect(() => appendEpisodeOutcome({ home, episode })).toThrow(/dir-lock refuses symlink/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
